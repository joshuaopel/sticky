"""Turn a mesh sample into everything the overlay and panels need."""

import numpy as np

from . import metrics, planarity
from .extract import sample_object


class Analysis:
    """Per-object analysis results, cached between redraws."""

    __slots__ = (
        "sample", "face_area", "face_uv_area", "face_normal", "face_density",
        "face_anisotropy", "face_projection_stretch", "face_planar_error",
        "face_stress", "face_flipped", "islands", "island_of_face", "summary",
        "target_density", "settings_key", "tri_loops", "tri_face",
    )

    def __init__(self, **kwargs):
        for slot in self.__slots__:
            setattr(self, slot, kwargs.get(slot))

    @property
    def n_faces(self):
        return self.sample.n_faces


def settings_key(props, unit_scale=1.0):
    """Everything that, when changed, invalidates a cached analysis."""
    return (
        props.uv_layer_name, props.selected_only, props.respect_seams,
        props.texture_width, props.texture_height, round(unit_scale, 9),
        props.target_density, props.use_auto_target, props.flat_stretch,
        props.fit_tolerance, props.signature_tolerance, props.tolerance,
    )


def analyse(obj, props, unit_scale=1.0):
    """Run the full analysis for one object. Returns None if it has no UVs."""
    sample = sample_object(
        obj,
        uv_layer_name=props.uv_layer_name,
        selected_only=props.selected_only,
        respect_seams=props.respect_seams,
    )
    if sample is None:
        return None

    pos = sample.world_positions()
    uv = sample.loop_uv
    start, total = sample.loop_start, sample.loop_total

    face_normal, face_area = metrics.face_normals_and_areas(pos, start, total)
    face_uv_area = metrics.face_uv_areas(uv, start, total)
    face_aniso = metrics.face_anisotropy(pos, uv, start, total)
    face_density = metrics.texel_density(
        face_uv_area, face_area, props.texture_width, props.texture_height,
        unit_scale=unit_scale,
    )

    islands, face_stretch, face_error = planarity.analyse_islands(
        pos, uv, start, total, face_normal, face_area, face_uv_area, face_aniso,
        sample.island_id, sample.n_islands,
        flat_stretch=props.flat_stretch,
        fit_tolerance=props.fit_tolerance,
        signature_tolerance=props.signature_tolerance,
    )

    target = _resolve_target(props, face_density, face_area)
    for island in islands:
        ids = island.face_ids
        island.density = float(
            metrics.texel_density(
                np.abs(face_uv_area[ids]).sum(), face_area[ids].sum(),
                props.texture_width, props.texture_height, unit_scale=unit_scale,
            )
        )

    face_stress = _stress(
        face_density, target, face_aniso, face_stretch, face_error,
        islands, sample.n_faces, props,
    )

    analysis = Analysis(
        sample=sample,
        face_area=face_area,
        face_uv_area=face_uv_area,
        face_normal=face_normal,
        face_density=face_density,
        face_anisotropy=face_aniso,
        face_projection_stretch=face_stretch,
        face_planar_error=face_error,
        face_stress=face_stress,
        face_flipped=face_uv_area < 0.0,
        islands=islands,
        island_of_face=sample.island_id,
        target_density=target,
        settings_key=settings_key(props, unit_scale),
        tri_loops=None,
        tri_face=None,
    )
    analysis.summary = summarise(analysis, props)
    return analysis


def _resolve_target(props, face_density, face_area):
    """Target texel density, either typed in or averaged off the mesh."""
    if not props.use_auto_target:
        return max(float(props.target_density), 1e-6)
    weight = np.maximum(face_area, metrics.EPS)
    mean = float((face_density * weight).sum() / weight.sum())
    return max(mean, 1e-6)


def _stress(face_density, target, face_aniso, face_stretch, face_error,
            islands, n_faces, props):
    """Blend the individual readings into one 0-1 "how wrong is this" value.

    Each term is scaled so that 1.0 means "one doubling off", which is the point
    where a texture visibly breaks down.
    """
    ratio = metrics.density_ratio(face_density, target)
    density_term = np.abs(np.log2(np.maximum(ratio, 1e-6)))
    stretch_term = np.log2(np.maximum(face_aniso, 1.0))

    # Only islands that were actually forced through a projection are penalised
    # for their normals; an organic unwrap is allowed to have curvature.
    planar_term = np.zeros(n_faces)
    for island in islands:
        if island.verdict == planarity.OVERREACH:
            ids = island.face_ids
            planar_term[ids] = np.log2(np.maximum(face_stretch[ids], 1.0))

    combined = np.maximum(np.maximum(density_term, stretch_term), planar_term)
    return np.clip(combined, 0.0, 1.0)


def summarise(analysis, props):
    """Headline numbers for the sidebar."""
    sample = analysis.sample
    area = analysis.face_area
    total_area = float(area.sum())
    weight = np.maximum(area, metrics.EPS)

    counts = {verdict: 0 for verdict in planarity.VERDICTS}
    island_area = {verdict: 0.0 for verdict in planarity.VERDICTS}
    for island in analysis.islands:
        counts[island.verdict] += 1
        island_area[island.verdict] += island.area

    tolerance = props.tolerance / 100.0
    ratio = metrics.density_ratio(analysis.face_density, analysis.target_density)
    in_band = (ratio >= 1.0 - tolerance) & (ratio <= 1.0 + tolerance)

    return {
        "faces": sample.n_faces,
        "islands": sample.n_islands,
        "uv_layer": sample.uv_layer_name,
        "target_density": analysis.target_density,
        "mean_density": float((analysis.face_density * weight).sum() / weight.sum()),
        "min_density": float(analysis.face_density.min()) if sample.n_faces else 0.0,
        "max_density": float(analysis.face_density.max()) if sample.n_faces else 0.0,
        "in_band_fraction": float(area[in_band].sum() / max(total_area, metrics.EPS)),
        "mean_anisotropy": float(
            (analysis.face_anisotropy * weight).sum() / weight.sum()
        ),
        "max_anisotropy": float(analysis.face_anisotropy.max()) if sample.n_faces else 1.0,
        "flipped_faces": int(analysis.face_flipped.sum()),
        "mean_stress": float((analysis.face_stress * weight).sum() / weight.sum()),
        "uv_coverage": float(np.abs(analysis.face_uv_area).sum()),
        "verdict_counts": counts,
        "verdict_area": island_area,
        "total_area": total_area,
    }


def worst_islands(analysis, limit=10):
    """Islands ordered by how much they hurt, worst first."""
    scored = []
    for island in analysis.islands:
        stress = float(analysis.face_stress[island.face_ids].mean())
        penalty = 1.0 if island.verdict == planarity.OVERREACH else 0.0
        scored.append((stress + penalty, island))
    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [island for _, island in scored[:limit]]
