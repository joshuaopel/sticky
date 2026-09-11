"""Sidebar panels, mirrored into the 3D viewport and the UV editor."""

import bpy
from bpy.types import Panel

from .core import analysis as analysis_mod
from .core import cache, planarity
from .draw import overlay

CATEGORY = "Texel Tester"


def active_analysis(context):
    """Cached analysis for whichever object the panels should describe."""
    objects = overlay.target_objects(context)
    if not objects:
        return None, None
    active = context.active_object
    if active in objects:
        return active, cache.get(active.name)
    return objects[0], cache.get(objects[0].name)


def bar(fraction, width=20):
    """A text progress bar, so the panel reads the same on every Blender version."""
    filled = max(0, min(width, int(round(fraction * width))))
    return "█" * filled + "░" * (width - filled)


# --------------------------------------------------------------------------
# panel bodies
# --------------------------------------------------------------------------

def draw_main(self, context):
    layout = self.layout
    props = context.scene.texel_tester

    row = layout.row(align=True)
    row.prop(props, "show_overlay", text="", icon="OVERLAY")
    row.prop(props, "mode", text="")

    col = layout.column(align=True)
    col.use_property_split = True
    col.use_property_decorate = False
    col.prop(props, "opacity")
    col.prop(props, "ramp")
    if props.mode == "DENSITY":
        col.prop(props, "density_octaves")

    row = layout.row(align=True)
    row.scale_y = 1.3
    row.operator("texel_tester.analyze", icon="SHADERFX")
    row.operator("texel_tester.clear", text="", icon="TRASH")

    obj, analysis = active_analysis(context)
    if obj is None:
        layout.label(text="Select a mesh object", icon="INFO")
        return
    if analysis is None:
        layout.label(text=f"{obj.name}: not analysed yet", icon="INFO")
        return

    summary = analysis.summary
    box = layout.box()
    box.label(text=obj.name, icon="MESH_DATA")
    grid = box.grid_flow(columns=2, even_columns=True, align=True)
    grid.label(text="Islands")
    grid.label(text=str(summary["islands"]))
    grid.label(text="Mean density")
    grid.label(text=f"{summary['mean_density']:.0f} px/u")
    grid.label(text="Target")
    grid.label(text=f"{summary['target_density']:.0f} px/u")
    grid.label(text="Worst stretch")
    grid.label(text=f"{summary['max_anisotropy']:.2f}x")
    grid.label(text="UV coverage")
    grid.label(text=f"{summary['uv_coverage'] * 100:.1f}%")

    in_band = summary["in_band_fraction"]
    row = box.row()
    row.alert = in_band < 0.75
    row.label(text=f"On target  {bar(in_band)}  {in_band * 100:.0f}%")

    if summary["flipped_faces"]:
        row = box.row()
        row.alert = True
        row.label(text=f"{summary['flipped_faces']} flipped face(s)", icon="ERROR")


def draw_target(self, context):
    layout = self.layout
    layout.use_property_split = True
    layout.use_property_decorate = False
    props = context.scene.texel_tester

    col = layout.column(align=True)
    col.prop(props, "texture_preset")
    if props.texture_preset == "CUSTOM":
        col.prop(props, "custom_width")
        col.prop(props, "custom_height")

    col = layout.column(align=True)
    col.prop(props, "use_auto_target")
    sub = col.column(align=True)
    sub.enabled = not props.use_auto_target
    sub.prop(props, "target_density")
    col.prop(props, "tolerance")
    layout.operator("texel_tester.sample_density", icon="EYEDROPPER")

    col = layout.column(align=True)
    col.prop(props, "use_scene_unit_scale")
    sub = col.column(align=True)
    sub.enabled = not props.use_scene_unit_scale
    sub.prop(props, "unit_scale")

    active = context.active_object
    col = layout.column(align=True)
    if active is not None and active.type == "MESH":
        col.prop_search(props, "uv_layer_name", active.data, "uv_layers", text="UV Map")
    else:
        col.prop(props, "uv_layer_name")
    col.prop(props, "selected_only")
    col.prop(props, "respect_seams")


def draw_planarity(self, context):
    layout = self.layout
    props = context.scene.texel_tester
    _obj, analysis = active_analysis(context)

    col = layout.column(align=True)
    col.use_property_split = True
    col.use_property_decorate = False
    col.prop(props, "flat_stretch")
    col.prop(props, "fit_tolerance")
    col.prop(props, "signature_tolerance")

    if analysis is None:
        layout.label(text="Run Analyze to see verdicts", icon="INFO")
        return

    counts = analysis.summary["verdict_counts"]
    areas = analysis.summary["verdict_area"]
    total_area = max(analysis.summary["total_area"], 1e-12)

    box = layout.box()
    for verdict in planarity.VERDICTS:
        row = box.row(align=True)
        share = areas[verdict] / total_area
        row.label(text=f"{planarity.VERDICT_LABEL[verdict]}: {counts[verdict]}"
                       f"  ({share * 100:.0f}% area)")
        op = row.operator("texel_tester.select_verdict", text="", icon="RESTRICT_SELECT_OFF")
        op.verdict = verdict
        op.extend = False

    if counts[planarity.OVERREACH]:
        note = box.column()
        note.alert = True
        note.label(text="Planar overreach found", icon="ERROR")
        for line in _wrap(planarity.VERDICT_ADVICE[planarity.OVERREACH]):
            note.label(text=line)
    elif counts[planarity.CANDIDATE]:
        note = box.column()
        for line in _wrap(planarity.VERDICT_ADVICE[planarity.CANDIDATE]):
            note.label(text=line)


def draw_islands(self, context):
    layout = self.layout
    props = context.scene.texel_tester
    _obj, analysis = active_analysis(context)
    layout.prop(props, "report_limit")

    if analysis is None:
        layout.label(text="Run Analyze first", icon="INFO")
        return

    for island in analysis_mod.worst_islands(analysis, props.report_limit):
        box = layout.box()
        row = box.row(align=True)
        row.alert = island.verdict == planarity.OVERREACH
        row.label(text=f"Island {island.index}: {planarity.VERDICT_LABEL[island.verdict]}")
        col = box.column(align=True)
        col.scale_y = 0.8
        col.label(text=f"{island.density:.0f} px/u   {len(island.face_ids)} faces")
        col.label(text=f"normal cone {island.cone_angle:.1f} deg")
        col.label(text=f"projection cost {island.projection_stretch_max:.2f}x"
                       f"   measured {island.measured_stretch:.2f}x")
        col.label(text=f"planar fit error {island.planar_error:.4f}")


def draw_tools(self, context):
    layout = self.layout
    props = context.scene.texel_tester

    col = layout.column(align=True)
    col.use_property_split = True
    col.use_property_decorate = False
    col.prop(props, "select_threshold")
    col.operator("texel_tester.select_stressed", icon="RESTRICT_SELECT_OFF")

    layout.separator()
    layout.operator("texel_tester.set_density", icon="MOD_MESHDEFORM")
    layout.operator("texel_tester.planar_project", icon="MOD_UVPROJECT")

    layout.separator()
    layout.operator("texel_tester.report", icon="TEXT")


def draw_display(self, context):
    layout = self.layout
    props = context.scene.texel_tester
    col = layout.column(align=True)
    col.prop(props, "show_in_uv_editor")
    col.prop(props, "show_island_labels")
    col.prop(props, "show_legend")
    col.separator()
    col.prop(props, "live_update")
    sub = col.column(align=True)
    sub.enabled = props.live_update
    sub.prop(props, "live_face_limit")


def _wrap(text, width=34):
    words, lines, current = text.split(), [], ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if len(candidate) > width and current:
            lines.append(current)
            current = word
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


# --------------------------------------------------------------------------
# panel classes, generated for both editors
# --------------------------------------------------------------------------

PANELS = (
    ("MAIN", "Texel Tester", draw_main, None, set()),
    ("TARGET", "Target", draw_target, "MAIN", set()),
    ("PLANARITY", "Planarity", draw_planarity, "MAIN", set()),
    ("ISLANDS", "Worst Islands", draw_islands, "MAIN", {"DEFAULT_CLOSED"}),
    ("TOOLS", "Tools", draw_tools, "MAIN", set()),
    ("DISPLAY", "Display", draw_display, "MAIN", {"DEFAULT_CLOSED"}),
)

SPACES = (
    ("VIEW3D", "VIEW_3D", "UI"),
    ("IMAGE", "IMAGE_EDITOR", "UI"),
)

classes = []


def _make_panels():
    for space_tag, space_type, region_type in SPACES:
        for key, label, draw, parent, options in PANELS:
            idname = f"TEXEL_PT_{space_tag.lower()}_{key.lower()}"
            namespace = {
                "bl_idname": idname,
                "bl_label": label,
                "bl_space_type": space_type,
                "bl_region_type": region_type,
                "bl_category": CATEGORY,
                "bl_options": options,
                "draw": draw,
            }
            if parent is not None:
                namespace["bl_parent_id"] = f"TEXEL_PT_{space_tag.lower()}_{parent.lower()}"
            if space_type == "IMAGE_EDITOR":
                namespace["poll"] = classmethod(
                    lambda cls, context: getattr(context.space_data, "mode", "") == "UV"
                )
            classes.append(type(idname, (Panel,), namespace))


_make_panels()


def register():
    for cls in classes:
        bpy.utils.register_class(cls)


def unregister():
    for cls in reversed(classes):
        try:
            bpy.utils.unregister_class(cls)
        except RuntimeError:
            pass
