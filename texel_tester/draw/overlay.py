"""GPU overlay for the 3D viewport and the UV editor."""

import traceback

import blf
import bpy
import gpu
import numpy as np
from gpu_extras.batch import batch_for_shader

from ..core import analysis as analysis_mod
from ..core import cache, metrics, planarity
from ..props import resolve_unit_scale
from . import colors as ramps

_HANDLES = []
_BATCHES = {}
_REPORTED_ERRORS = set()


def _safe_draw(function):
    """Keep a failing callback from spamming the console every frame.

    A raise inside a draw handler repeats at the refresh rate, so each distinct
    failure is printed once and then swallowed.
    """
    def wrapper(*args, **kwargs):
        try:
            return function(*args, **kwargs)
        except Exception as error:  # noqa: BLE001 - a draw handler must not raise
            key = (function.__name__, type(error).__name__, str(error))
            if key not in _REPORTED_ERRORS:
                _REPORTED_ERRORS.add(key)
                traceback.print_exc()
                print(f"[Texel Tester] {function.__name__} disabled for this error")
        return None

    wrapper.__name__ = function.__name__
    wrapper.__doc__ = function.__doc__
    return wrapper


def settings(context):
    """Add-on settings, or None when the context has no scene yet."""
    scene = getattr(context, "scene", None)
    return getattr(scene, "texel_tester", None) if scene is not None else None


# --------------------------------------------------------------------------
# colour assembly
# --------------------------------------------------------------------------

def face_colors(analysis, props):
    """One RGB colour per face for the current overlay mode."""
    mode = props.mode
    ramp = ramps.VIRIDIS_RAMP if props.ramp == "VIRIDIS" else None

    if mode == "DENSITY":
        unit = ramps.density_to_unit(
            analysis.face_density, analysis.target_density, props.density_octaves
        )
        return ramps.apply_ramp(unit, ramp or ramps.DENSITY_RAMP)

    if mode == "STRETCH":
        unit = np.clip(np.log2(np.maximum(analysis.face_anisotropy, 1.0)), 0.0, 1.0)
        return ramps.apply_ramp(unit, ramp or ramps.STRESS_RAMP)

    if mode == "PROJECTION":
        unit = np.clip(
            np.log2(np.maximum(analysis.face_projection_stretch, 1.0)), 0.0, 1.0
        )
        return ramps.apply_ramp(unit, ramp or ramps.STRESS_RAMP)

    if mode == "PLANARITY":
        out = np.empty((analysis.n_faces, 3))
        out[:] = ramps.NEUTRAL_COLOR
        for island in analysis.islands:
            out[island.face_ids] = ramps.VERDICT_COLORS[island.verdict]
        return out

    if mode == "ISLANDS":
        return ramps.islands_to_hues(analysis.island_of_face, analysis.sample.n_islands)

    if mode == "FLIPPED":
        out = np.empty((analysis.n_faces, 3))
        out[:] = ramps.NEUTRAL_COLOR
        out[analysis.face_flipped] = ramps.FLIPPED_COLOR
        return out

    # STRESS, the default.
    return ramps.apply_ramp(analysis.face_stress, ramp or ramps.STRESS_RAMP)


def _triangle_arrays(analysis):
    """Fan-triangulated loop indices, cached on the analysis."""
    if analysis.tri_loops is None:
        sample = analysis.sample
        i0, i1, i2, tri_face = metrics.fan_triangles(sample.loop_start, sample.loop_total)
        analysis.tri_loops = np.column_stack([i0, i1, i2]).reshape(-1)
        analysis.tri_face = tri_face
    return analysis.tri_loops, analysis.tri_face


def build_batches(analysis, props):
    """Build the 3D and UV batches for one analysis."""
    sample = analysis.sample
    tri_loops, tri_face = _triangle_arrays(analysis)
    if len(tri_loops) == 0:
        return None, None

    rgb = face_colors(analysis, props)
    rgba = np.empty((len(rgb), 4))
    rgba[:, :3] = rgb
    rgba[:, 3] = props.opacity
    vert_colors = np.repeat(rgba[tri_face], 3, axis=0)

    world = sample.world_positions()
    positions = world[tri_loops]

    # Lift the overlay off the surface so it wins the depth test cleanly.
    extent = float(np.linalg.norm(world.max(axis=0) - world.min(axis=0)))
    if extent > 0.0:
        normals = np.repeat(analysis.face_normal[tri_face], 3, axis=0)
        positions = positions + normals * (extent * 2e-4)

    shader = gpu.shader.from_builtin("FLAT_COLOR")
    batch_3d = batch_for_shader(
        shader, "TRIS",
        {"pos": positions.astype(np.float32), "color": vert_colors.astype(np.float32)},
    )

    uv_flat = sample.loop_uv[tri_loops]
    uv_positions = np.column_stack([uv_flat, np.zeros(len(uv_flat))])
    batch_uv = batch_for_shader(
        shader, "TRIS",
        {"pos": uv_positions.astype(np.float32), "color": vert_colors.astype(np.float32)},
    )
    return batch_3d, batch_uv


def _batch_key(analysis, props):
    return (
        id(analysis), props.mode, props.ramp, round(props.opacity, 4),
        round(props.density_octaves, 4), tuple(analysis.sample.matrix[0]),
        tuple(analysis.sample.matrix[1]), tuple(analysis.sample.matrix[2]),
    )


def get_batches(analysis, props):
    key = _batch_key(analysis, props)
    entry = _BATCHES.get(analysis.sample.object_name)
    if entry is None or entry[0] != key:
        batch_3d, batch_uv = build_batches(analysis, props)
        entry = (key, batch_3d, batch_uv)
        _BATCHES[analysis.sample.object_name] = entry
    return entry[1], entry[2]


def invalidate_batches(object_name=None):
    if object_name is None:
        _BATCHES.clear()
    else:
        _BATCHES.pop(object_name, None)


# --------------------------------------------------------------------------
# keeping the cache current
# --------------------------------------------------------------------------

def target_objects(context):
    """Objects the overlay should cover, given the current mode."""
    if context.mode == "EDIT_MESH":
        return [obj for obj in context.objects_in_mode if obj.type == "MESH"]
    objects = [obj for obj in context.selected_objects if obj.type == "MESH"]
    if not objects and context.active_object and context.active_object.type == "MESH":
        objects = [context.active_object]
    return objects


def ensure_analysis(context, obj, props, force=False):
    """Return a current analysis for ``obj``, recomputing only when needed."""
    unit_scale = resolve_unit_scale(context, props)
    existing = cache.get(obj.name)
    stale = (
        existing is None
        or cache.is_dirty(obj.name)
        or existing.settings_key != analysis_mod.settings_key(props, unit_scale)
    )
    if not stale:
        return existing
    if not force:
        if not props.live_update:
            return existing
        if len(obj.data.polygons) > props.live_face_limit:
            return existing

    result = analysis_mod.analyse(obj, props, unit_scale=unit_scale)
    if result is None:
        cache.drop(obj.name)
        invalidate_batches(obj.name)
        return None
    cache.store(obj.name, result)
    invalidate_batches(obj.name)
    return result


# --------------------------------------------------------------------------
# draw callbacks
# --------------------------------------------------------------------------

def _visible_analyses(context, props):
    for obj in target_objects(context):
        analysis = ensure_analysis(context, obj, props)
        if analysis is not None:
            yield obj, analysis


@_safe_draw
def draw_view3d():
    context = bpy.context
    props = settings(context)
    if props is None or not props.show_overlay:
        return

    shader = gpu.shader.from_builtin("FLAT_COLOR")
    gpu.state.blend_set("ALPHA")
    gpu.state.depth_test_set("LESS_EQUAL")
    gpu.state.face_culling_set("NONE")
    try:
        for _obj, analysis in _visible_analyses(context, props):
            batch_3d, _ = get_batches(analysis, props)
            if batch_3d is not None:
                batch_3d.draw(shader)
    finally:
        gpu.state.depth_test_set("NONE")
        gpu.state.blend_set("NONE")


@_safe_draw
def draw_uv_editor():
    context = bpy.context
    props = settings(context)
    if props is None or not props.show_overlay or not props.show_in_uv_editor:
        return
    space = context.space_data
    if space is None or getattr(space, "mode", "") != "UV":
        return

    shader = gpu.shader.from_builtin("FLAT_COLOR")
    gpu.state.blend_set("ALPHA")
    try:
        for _obj, analysis in _visible_analyses(context, props):
            _, batch_uv = get_batches(analysis, props)
            if batch_uv is not None:
                batch_uv.draw(shader)
    finally:
        gpu.state.blend_set("NONE")


# --------------------------------------------------------------------------
# text overlays
# --------------------------------------------------------------------------

FONT_ID = 0


def _set_font_size(size):
    try:
        blf.size(FONT_ID, size)
    except TypeError:  # Blender 3.x wanted a DPI argument
        blf.size(FONT_ID, size, 72)


def _legend_entries(props, analysis):
    mode = props.mode
    if mode == "PLANARITY":
        return [
            (ramps.VERDICT_COLORS[v], planarity.VERDICT_LABEL[v])
            for v in planarity.VERDICTS
        ]
    if mode == "FLIPPED":
        return [(ramps.FLIPPED_COLOR, "Flipped"), (ramps.NEUTRAL_COLOR, "Correct")]
    if mode == "ISLANDS":
        return []
    if mode == "DENSITY":
        octaves = props.density_octaves
        ramp = ramps.VIRIDIS_RAMP if props.ramp == "VIRIDIS" else ramps.DENSITY_RAMP
        target = analysis.target_density if analysis else props.target_density
        return [
            (tuple(ramps.apply_ramp([0.0], ramp)[0]), f"{target / 2 ** octaves:.0f} px/u"),
            (tuple(ramps.apply_ramp([0.5], ramp)[0]), f"{target:.0f} px/u (target)"),
            (tuple(ramps.apply_ramp([1.0], ramp)[0]), f"{target * 2 ** octaves:.0f} px/u"),
        ]
    ramp = ramps.VIRIDIS_RAMP if props.ramp == "VIRIDIS" else ramps.STRESS_RAMP
    high = {"STRETCH": "2x smeared", "PROJECTION": "2x projection cost"}.get(mode, "1 octave off")
    return [
        (tuple(ramps.apply_ramp([0.0], ramp)[0]), "clean"),
        (tuple(ramps.apply_ramp([1.0], ramp)[0]), high),
    ]


@_safe_draw
def draw_legend():
    context = bpy.context
    props = settings(context)
    if props is None or not props.show_overlay or not props.show_legend:
        return

    analysis = None
    for _obj, found in _visible_analyses(context, props):
        analysis = found
        break
    entries = _legend_entries(props, analysis)
    if not entries:
        return

    shader = gpu.shader.from_builtin("UNIFORM_COLOR")
    swatch, spacing = 12, 18
    left = 16
    bottom = 16 + spacing * (len(entries) - 1)

    gpu.state.blend_set("ALPHA")
    _set_font_size(11)
    try:
        for row, (color, label) in enumerate(entries):
            y = bottom - row * spacing
            x0, x1 = left, left + swatch
            y0, y1 = y, y + swatch
            # Two triangles rather than a fan: TRI_FAN is unavailable on the
            # Metal and Vulkan backends.
            quad = (
                (x0, y0, 0.0), (x1, y0, 0.0), (x1, y1, 0.0),
                (x0, y0, 0.0), (x1, y1, 0.0), (x0, y1, 0.0),
            )
            batch = batch_for_shader(shader, "TRIS", {"pos": quad})
            shader.uniform_float("color", (color[0], color[1], color[2], 0.9))
            batch.draw(shader)

            blf.position(FONT_ID, left + swatch + 8, y + 1, 0)
            blf.color(FONT_ID, 1.0, 1.0, 1.0, 0.9)
            blf.draw(FONT_ID, label)
    finally:
        gpu.state.blend_set("NONE")


@_safe_draw
def draw_uv_labels():
    context = bpy.context
    props = settings(context)
    if props is None or not props.show_overlay or not props.show_island_labels:
        return
    space = context.space_data
    if space is None or getattr(space, "mode", "") != "UV":
        return

    view2d = context.region.view2d
    _set_font_size(10)
    for _obj, analysis in _visible_analyses(context, props):
        for island in analysis.islands:
            if island.uv_center is None:
                continue
            x, y = view2d.view_to_region(
                float(island.uv_center[0]), float(island.uv_center[1]), clip=False
            )
            color = ramps.VERDICT_COLORS[island.verdict]
            blf.color(FONT_ID, color[0], color[1], color[2], 1.0)
            blf.position(FONT_ID, x, y, 0)
            blf.draw(FONT_ID, f"{island.density:.0f} px/u  {planarity.VERDICT_LABEL[island.verdict]}")


# --------------------------------------------------------------------------
# registration
# --------------------------------------------------------------------------

def register():
    _HANDLES.append((
        bpy.types.SpaceView3D,
        bpy.types.SpaceView3D.draw_handler_add(draw_view3d, (), "WINDOW", "POST_VIEW"),
    ))
    _HANDLES.append((
        bpy.types.SpaceView3D,
        bpy.types.SpaceView3D.draw_handler_add(draw_legend, (), "WINDOW", "POST_PIXEL"),
    ))
    _HANDLES.append((
        bpy.types.SpaceImageEditor,
        bpy.types.SpaceImageEditor.draw_handler_add(draw_uv_editor, (), "WINDOW", "POST_VIEW"),
    ))
    _HANDLES.append((
        bpy.types.SpaceImageEditor,
        bpy.types.SpaceImageEditor.draw_handler_add(draw_uv_labels, (), "WINDOW", "POST_PIXEL"),
    ))


def unregister():
    _REPORTED_ERRORS.clear()
    while _HANDLES:
        space, handle = _HANDLES.pop()
        try:
            space.draw_handler_remove(handle, "WINDOW")
        except (ValueError, RuntimeError):
            pass
    _BATCHES.clear()
