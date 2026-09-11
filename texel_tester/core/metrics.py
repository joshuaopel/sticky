"""Pure-numpy geometry metrics for Texel Tester.

This module deliberately has no ``bpy`` import: everything here operates on
flat numpy arrays so it can be unit tested outside of Blender.

Mesh data is passed around in a "loop array" layout that mirrors Blender's own:

    loop_pos    (L, 3) corner positions, faces stored contiguously
    loop_uv     (L, 2) corner UVs, same ordering
    loop_start  (F,)   index of each face's first corner
    loop_total  (F,)   corner count of each face
"""

import numpy as np

EPS = 1e-12


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def _normalize(vecs, eps=EPS):
    """Row-wise normalize, leaving zero-length rows as zero."""
    length = np.linalg.norm(vecs, axis=-1, keepdims=True)
    return np.divide(vecs, np.maximum(length, eps))


def next_loop_index(loop_start, loop_total):
    """Index of the next corner within the same face, wrapping at the end."""
    total = int(loop_total.sum())
    nxt = np.arange(1, total + 1, dtype=np.int64)
    nxt[loop_start + loop_total - 1] = loop_start
    return nxt


def fan_triangles(loop_start, loop_total):
    """Fan triangulate every face.

    Returns ``(i0, i1, i2, tri_face)`` where the first three are loop indices
    and ``tri_face`` maps each triangle back to its face.
    """
    counts = (loop_total - 2).astype(np.int64)
    counts = np.maximum(counts, 0)
    if counts.sum() == 0:
        empty_i = np.zeros(0, dtype=np.int64)
        return empty_i, empty_i, empty_i, empty_i
    tri_face = np.repeat(np.arange(len(loop_total), dtype=np.int64), counts)
    base = np.repeat(loop_start.astype(np.int64), counts)
    # local triangle number inside its face: 0, 1, 2, ... per face
    local = np.arange(int(counts.sum()), dtype=np.int64) - np.repeat(
        np.cumsum(counts) - counts, counts
    )
    return base, base + local + 1, base + local + 2, tri_face


# --------------------------------------------------------------------------
# per-face areas and normals
# --------------------------------------------------------------------------

def face_normals_and_areas(loop_pos, loop_start, loop_total):
    """Newell normal and area for every face. Works on non-planar n-gons."""
    if len(loop_start) == 0:
        return np.zeros((0, 3)), np.zeros(0)
    nxt = next_loop_index(loop_start, loop_total)
    twice_area = np.add.reduceat(
        np.cross(loop_pos, loop_pos[nxt]), loop_start.astype(np.int64), axis=0
    )
    area = 0.5 * np.linalg.norm(twice_area, axis=1)
    return _normalize(twice_area), area


def face_uv_areas(loop_uv, loop_start, loop_total):
    """Signed UV area per face. Negative means the face is mirrored in UV space."""
    if len(loop_start) == 0:
        return np.zeros(0)
    nxt = next_loop_index(loop_start, loop_total)
    u, v = loop_uv[:, 0], loop_uv[:, 1]
    cross = u * v[nxt] - u[nxt] * v
    return 0.5 * np.add.reduceat(cross, loop_start.astype(np.int64))


# --------------------------------------------------------------------------
# texel density
# --------------------------------------------------------------------------

def texel_density(uv_area, geo_area, tex_width, tex_height, unit_scale=1.0):
    """Texels per scene unit.

    A face covering ``uv_area`` of a ``tex_width`` x ``tex_height`` image holds
    ``uv_area * w * h`` pixels, spread over ``geo_area`` square units.
    """
    pixels = np.abs(uv_area) * float(tex_width) * float(tex_height)
    area = np.maximum(np.abs(geo_area) * (float(unit_scale) ** 2), EPS)
    return np.sqrt(pixels / area)


def density_ratio(density, target):
    """Density as a multiple of the target, guarded against zeros."""
    target = max(float(target), EPS)
    return density / target


# --------------------------------------------------------------------------
# per-triangle distortion (the UV "stress" term)
# --------------------------------------------------------------------------

def triangle_singular_values(loop_pos, loop_uv, loop_start, loop_total):
    """Singular values of the surface -> UV Jacobian, per fan triangle.

    ``sigma1 >= sigma2``. ``sigma1 * sigma2`` is the area scale factor and
    ``sigma1 / sigma2`` is the anisotropy: 1.0 means angles are preserved
    (conformal), larger means the texture is smeared along one axis.

    Returns ``(sigma1, sigma2, tri_face, tri_area)``. Degenerate triangles come
    back with zero singular values and zero area so they drop out of any
    area-weighted average.
    """
    i0, i1, i2, tri_face = fan_triangles(loop_start, loop_total)
    if len(i0) == 0:
        z = np.zeros(0)
        return z, z, tri_face, z

    e1 = loop_pos[i1] - loop_pos[i0]
    e2 = loop_pos[i2] - loop_pos[i0]

    # Orthonormal basis in the triangle plane: e1 becomes the local x axis.
    a = np.linalg.norm(e1, axis=1)
    t_axis = _normalize(e1)
    c = np.einsum("ij,ij->i", e2, t_axis)
    perp = e2 - t_axis * c[:, None]
    d = np.linalg.norm(perp, axis=1)

    valid = (a > 1e-9) & (d > 1e-9)
    a_safe = np.where(valid, a, 1.0)
    d_safe = np.where(valid, d, 1.0)

    q0 = loop_uv[i1] - loop_uv[i0]   # UV image of e1
    q1 = loop_uv[i2] - loop_uv[i0]   # UV image of e2

    # J = Q @ inv(P) with P upper triangular [[a, c], [0, d]].
    j00 = q0[:, 0] / a_safe
    j10 = q0[:, 1] / a_safe
    j01 = (q1[:, 0] - j00 * c) / d_safe
    j11 = (q1[:, 1] - j10 * c) / d_safe

    e = j00 * j00 + j10 * j10
    f = j00 * j01 + j10 * j11
    g = j01 * j01 + j11 * j11
    disc = np.sqrt(np.maximum((e - g) ** 2 + 4.0 * f * f, 0.0))
    s1 = np.sqrt(np.maximum(0.5 * (e + g + disc), 0.0))
    s2 = np.sqrt(np.maximum(0.5 * (e + g - disc), 0.0))

    s1 = np.where(valid, s1, 0.0)
    s2 = np.where(valid, s2, 0.0)
    tri_area = np.where(valid, 0.5 * a * d, 0.0)
    return s1, s2, tri_face, tri_area


def face_anisotropy(loop_pos, loop_uv, loop_start, loop_total):
    """Per-face angular distortion, area weighted across its fan triangles.

    1.0 means the face's UVs preserve angles. 2.0 means the texture is stretched
    twice as far in one direction as the other.
    """
    n_faces = len(loop_start)
    out = np.ones(n_faces)
    s1, s2, tri_face, tri_area = triangle_singular_values(
        loop_pos, loop_uv, loop_start, loop_total
    )
    if len(s1) == 0:
        return out

    ratio = np.where(s2 > 1e-9, s1 / np.maximum(s2, EPS), 1.0)
    num = np.bincount(tri_face, weights=ratio * tri_area, minlength=n_faces)
    den = np.bincount(tri_face, weights=tri_area, minlength=n_faces)
    good = den > EPS
    out[good] = num[good] / den[good]
    return np.maximum(out, 1.0)
