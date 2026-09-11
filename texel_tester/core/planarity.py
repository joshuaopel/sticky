"""Planar-mapping analysis: face normals crossed with UV islands.

Two independent questions are asked of every UV island:

1. *Should* it be planar mapped?  Answered from face normals alone.  Projecting
   an island along its average normal ``N`` scales each face's area by
   ``dot(n, N)``, so ``1 / dot(n, N)`` is exactly the stretch a planar
   projection would inflict on that face.  A flat island has a projection
   stretch of 1.0 everywhere; a hemisphere has faces approaching infinity.

2. *Is* it planar mapped?  Answered from the UVs.  A planar projection followed
   by any pan/rotate/scale/skew is an affine map, so if the island really is
   planar mapped there exists a single 2x3 affine transform taking the
   projected positions onto the stored UVs.  Fitting that transform by least
   squares and measuring the leftover residual gives a scale-free error.

   The affine residual alone is not quite enough.  A symmetric roof unfolded
   perfectly flat is *also* an exact affine image of its own top-down
   projection, because both slopes share one scale factor.  So the residual is
   paired with a second reading: does the island actually carry the angular
   distortion that the projection would have inflicted?  A projected roof shows
   the predicted anisotropy in its UVs; an unfolded one is conformal.

Crossing the two answers yields the verdict matrix in ``VERDICTS``.
"""

import numpy as np

from .metrics import EPS

# Verdict ids. Kept as plain strings so they can cross into Blender enums.
OPTIMAL = "OPTIMAL"        # flat, and already planar mapped
CANDIDATE = "CANDIDATE"    # flat, but unwrapped some other way
OVERREACH = "OVERREACH"    # curved, yet forced through a planar projection
ORGANIC = "ORGANIC"        # curved, and unwrapped accordingly

VERDICTS = (OPTIMAL, CANDIDATE, OVERREACH, ORGANIC)

VERDICT_LABEL = {
    OPTIMAL: "Optimal planar",
    CANDIDATE: "Planar candidate",
    OVERREACH: "Planar overreach",
    ORGANIC: "Organic unwrap",
}

VERDICT_ADVICE = {
    OPTIMAL: "Flat island, planar mapped. Nothing to fix.",
    CANDIDATE: "Island is flat but not planar mapped. A planar project would "
               "remove the distortion the current unwrap is adding.",
    OVERREACH: "Curved island squashed through a planar projection. Split it "
               "at the hard normals or use a conformal unwrap.",
    ORGANIC: "Curved island, unwrapped rather than projected. Judge it on "
             "stretch and texel density instead.",
}


class IslandStats:
    """Per-island analysis results."""

    __slots__ = (
        "index", "face_ids", "normal", "area", "uv_area", "coherence",
        "cone_angle", "projection_stretch", "projection_stretch_max",
        "planar_error", "skew", "verdict", "density", "uv_center", "uv_diag",
        "measured_stretch", "stretch_signature",
    )

    def __init__(self, **kwargs):
        for slot in self.__slots__:
            setattr(self, slot, kwargs.get(slot))

    def as_dict(self):
        return {slot: getattr(self, slot) for slot in self.__slots__}


def loops_of_faces(loop_start, loop_total, face_ids):
    """Corner indices belonging to ``face_ids``, plus each corner's face id.

    Faces are contiguous in loop order, so this beats masking the whole mesh
    once per island.
    """
    starts = loop_start[face_ids].astype(np.int64)
    counts = loop_total[face_ids].astype(np.int64)
    total = int(counts.sum())
    if total == 0:
        empty = np.zeros(0, dtype=np.int64)
        return empty, empty
    offsets = np.arange(total, dtype=np.int64) - np.repeat(np.cumsum(counts) - counts, counts)
    return offsets + np.repeat(starts, counts), np.repeat(face_ids, counts)


def orthonormal_basis(normal):
    """Two unit vectors spanning the plane perpendicular to ``normal``."""
    up = np.array([0.0, 0.0, 1.0])
    if abs(float(np.dot(normal, up))) > 0.99:
        up = np.array([0.0, 1.0, 0.0])
    tangent = np.cross(up, normal)
    tangent /= max(np.linalg.norm(tangent), EPS)
    bitangent = np.cross(normal, tangent)
    return tangent, bitangent


def projection_stretch(face_normal, island_normal):
    """Area stretch each face would suffer if projected along ``island_normal``.

    1.0 for a face already facing the projection direction, growing without
    bound as the face turns edge-on.
    """
    cos = np.abs(face_normal @ island_normal)
    return 1.0 / np.maximum(cos, 1e-4)


def fit_affine(points_2d, uvs, weights):
    """Weighted least-squares fit of ``uv ~ A @ p + t``.

    Returns ``(matrix_2x3, residual_per_point)``.
    """
    design = np.column_stack([points_2d, np.ones(len(points_2d))])
    w = np.sqrt(np.maximum(weights, 0.0))[:, None]
    solution, *_ = np.linalg.lstsq(design * w, uvs * w, rcond=None)
    residual = np.linalg.norm(design @ solution - uvs, axis=1)
    return solution.T, residual


def analyse_islands(
    loop_pos,
    loop_uv,
    loop_start,
    loop_total,
    face_normal,
    face_area,
    face_uv_area,
    face_anisotropy,
    island_id,
    n_islands,
    flat_stretch=1.05,
    fit_tolerance=0.02,
    signature_tolerance=0.5,
):
    """Run the planarity analysis for every island.

    ``flat_stretch`` is the worst projection stretch an island may have and
    still count as flat (1.05 = 5% area error, roughly an 18 degree cone).
    ``fit_tolerance`` is the affine residual, as a fraction of the island's UV
    diagonal, below which the island counts as planar mapped.
    ``signature_tolerance`` is the fraction of the projection's predicted
    distortion that must actually show up in the UVs, measured in log space,
    before a curved island is called a planar overreach.

    Returns ``(islands, face_projection_stretch, face_planar_error)``.
    """
    n_faces = len(loop_start)
    face_stretch = np.ones(n_faces)
    face_error = np.zeros(n_faces)
    islands = []

    for isle in range(n_islands):
        face_ids = np.flatnonzero(island_id == isle)
        if len(face_ids) == 0:
            continue

        areas = face_area[face_ids]
        normals = face_normal[face_ids]
        total_area = float(areas.sum())

        weighted = (normals * areas[:, None]).sum(axis=0)
        norm_len = float(np.linalg.norm(weighted))
        if norm_len < EPS:
            # Fully degenerate island (zero area). Fall back to the first normal.
            island_normal = normals[0] if len(normals) else np.array([0.0, 0.0, 1.0])
            coherence = 0.0
        else:
            island_normal = weighted / norm_len
            coherence = norm_len / max(total_area, EPS)

        stretch = projection_stretch(normals, island_normal)
        face_stretch[face_ids] = stretch
        cos = np.clip(np.abs(normals @ island_normal), -1.0, 1.0)
        cone_angle = float(np.degrees(np.arccos(cos.min()))) if len(cos) else 0.0
        stretch_mean = float(
            (stretch * areas).sum() / max(total_area, EPS)
        ) if total_area > EPS else float(stretch.mean())
        stretch_max = float(stretch.max())

        # Gather this island's corners.
        loop_ids, loop_face = loops_of_faces(loop_start, loop_total, face_ids)
        uvs = loop_uv[loop_ids]
        uv_min, uv_max = uvs.min(axis=0), uvs.max(axis=0)
        uv_diag = float(np.linalg.norm(uv_max - uv_min))
        uv_center = (uv_min + uv_max) * 0.5

        tangent, bitangent = orthonormal_basis(island_normal)
        pts = np.column_stack([loop_pos[loop_ids] @ tangent, loop_pos[loop_ids] @ bitangent])

        # Weight each corner by its share of its face's area, so dense areas of
        # the island do not dominate the fit.
        per_loop_area = (face_area / np.maximum(loop_total, 1))[loop_face]

        if len(loop_ids) < 3 or uv_diag < EPS:
            # Too small to distinguish: a triangle is planar by definition.
            planar_error, skew, residual = 0.0, 1.0, np.zeros(len(loop_ids))
        else:
            affine, residual = fit_affine(pts, uvs, per_loop_area)
            rms = float(
                np.sqrt(
                    (residual ** 2 * per_loop_area).sum()
                    / max(per_loop_area.sum(), EPS)
                )
            )
            planar_error = rms / uv_diag
            skew = _matrix_skew(affine[:, :2])

        # Push the residual back onto faces for the overlay.
        if len(loop_ids):
            scale = max(uv_diag, EPS)
            summed = np.bincount(loop_face, weights=residual / scale, minlength=n_faces)
            counts = np.bincount(loop_face, minlength=n_faces)
            hit = counts > 0
            face_error[hit] = summed[hit] / counts[hit]

        # How much angular distortion the UVs actually carry, against how much
        # a projection along the island normal would have caused.
        measured = float(
            (face_anisotropy[face_ids] * areas).sum() / max(total_area, EPS)
        ) if total_area > EPS else float(face_anisotropy[face_ids].mean())
        signature = _stretch_signature(measured, stretch_mean)

        is_flat = stretch_max <= flat_stretch
        is_affine = planar_error <= fit_tolerance
        if is_flat:
            # A flat island costs nothing to project, so the affine fit decides.
            verdict = OPTIMAL if is_affine else CANDIDATE
        elif is_affine and signature >= signature_tolerance:
            verdict = OVERREACH
        else:
            verdict = ORGANIC

        islands.append(
            IslandStats(
                index=isle,
                face_ids=face_ids,
                normal=island_normal,
                area=total_area,
                uv_area=float(np.abs(face_uv_area[face_ids]).sum()),
                coherence=float(coherence),
                cone_angle=cone_angle,
                projection_stretch=stretch_mean,
                projection_stretch_max=stretch_max,
                planar_error=float(planar_error),
                skew=float(skew),
                verdict=verdict,
                measured_stretch=measured,
                stretch_signature=signature,
                density=0.0,
                uv_center=uv_center,
                uv_diag=uv_diag,
            )
        )

    return islands, face_stretch, face_error


def _stretch_signature(measured, predicted):
    """Fraction of a projection's predicted distortion present in the UVs.

    1.0 means the UVs are stretched exactly as much as projecting along the
    island normal would stretch them, which is the fingerprint of a planar map.
    0.0 means the island is conformal, so it was unfolded rather than projected.
    """
    if predicted <= 1.0 + 1e-6:
        return 1.0  # Nothing to project away; the affine fit stands alone.
    return float(np.log(max(measured, 1.0)) / np.log(predicted))


def _matrix_skew(mat):
    """Ratio of the singular values of a 2x2 matrix (1.0 = similarity)."""
    e = mat[0, 0] ** 2 + mat[1, 0] ** 2
    f = mat[0, 0] * mat[0, 1] + mat[1, 0] * mat[1, 1]
    g = mat[0, 1] ** 2 + mat[1, 1] ** 2
    disc = np.sqrt(max((e - g) ** 2 + 4.0 * f * f, 0.0))
    s1 = np.sqrt(max(0.5 * (e + g + disc), 0.0))
    s2 = np.sqrt(max(0.5 * (e + g - disc), 0.0))
    if s2 < 1e-9:
        return float("inf")
    return float(s1 / s2)
