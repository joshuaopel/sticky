"""Scene-level settings for Texel Tester."""

import bpy
from bpy.props import (
    BoolProperty, EnumProperty, FloatProperty, IntProperty, StringProperty,
)
from bpy.types import PropertyGroup

from .core import cache

TEXTURE_PRESETS = (
    ("256", "256", "256 px"),
    ("512", "512", "512 px"),
    ("1024", "1024", "1024 px"),
    ("2048", "2048", "2048 px"),
    ("4096", "4096", "4096 px"),
    ("8192", "8192", "8192 px"),
    ("CUSTOM", "Custom", "Type an arbitrary resolution"),
)

OVERLAY_MODES = (
    ("STRESS", "UV Stress", "Worst of density error, stretch and planar overreach"),
    ("DENSITY", "Texel Density", "Texels per unit against the target"),
    ("STRETCH", "Stretch", "Angular distortion: how smeared the texture is"),
    ("PLANARITY", "Planarity", "Per-island planar-mapping verdict"),
    ("PROJECTION", "Projection Cost", "Stretch a planar projection would cause"),
    ("ISLANDS", "Islands", "Flat colour per UV island"),
    ("FLIPPED", "Flipped", "Faces mirrored in UV space"),
)


def _redraw(self, context):
    """Nudge every view that could be showing the overlay.

    The window manager is out of reach during file load and rendering, so this
    stays quiet rather than raising out of a property update.
    """
    window_manager = getattr(bpy.context, "window_manager", None)
    if window_manager is None:
        return
    for window in window_manager.windows:
        for area in window.screen.areas:
            if area.type in {"VIEW_3D", "IMAGE_EDITOR"}:
                area.tag_redraw()


def _reanalyse(self, context):
    cache.mark_all_dirty()
    _redraw(self, context)


class TexelTesterSettings(PropertyGroup):
    # -- overlay ----------------------------------------------------------
    show_overlay: BoolProperty(
        name="Show Overlay",
        description="Draw the analysis over the mesh and in the UV editor",
        default=True,
        update=_redraw,
    )
    mode: EnumProperty(
        name="Mode",
        description="Which reading the overlay colours by",
        items=OVERLAY_MODES,
        default="STRESS",
        update=_redraw,
    )
    ramp: EnumProperty(
        name="Ramp",
        description="Colour scheme used for continuous readings",
        items=(
            ("DEFAULT", "Default", "Green through red"),
            ("VIRIDIS", "Viridis", "Perceptually even, easier on colour vision deficiency"),
        ),
        default="DEFAULT",
        update=_redraw,
    )
    opacity: FloatProperty(
        name="Opacity",
        description="Overlay strength",
        default=0.65, min=0.0, max=1.0, subtype="FACTOR",
        update=_redraw,
    )
    show_in_uv_editor: BoolProperty(
        name="UV Editor Overlay",
        description="Also shade the islands in the UV editor",
        default=True,
        update=_redraw,
    )
    show_legend: BoolProperty(
        name="Legend",
        description="Draw a colour key in the corner of the viewport",
        default=True,
        update=_redraw,
    )
    show_island_labels: BoolProperty(
        name="Island Labels",
        description="Write each island's verdict over it in the UV editor",
        default=False,
        update=_redraw,
    )
    live_update: BoolProperty(
        name="Live Update",
        description="Re-analyse automatically while you edit. Turn off on heavy meshes",
        default=True,
        update=_redraw,
    )
    live_face_limit: IntProperty(
        name="Live Limit",
        description="Skip live updates on meshes with more faces than this",
        default=50000, min=100, soft_max=500000,
    )

    # -- what to measure --------------------------------------------------
    texture_preset: EnumProperty(
        name="Texture Size",
        items=TEXTURE_PRESETS,
        default="1024",
        update=_reanalyse,
    )
    custom_width: IntProperty(
        name="Width", default=1024, min=1, soft_max=16384, update=_reanalyse,
    )
    custom_height: IntProperty(
        name="Height", default=1024, min=1, soft_max=16384, update=_reanalyse,
    )
    target_density: FloatProperty(
        name="Target Density",
        description="Texels per scene unit the layout is aiming for",
        default=1024.0, min=0.001, soft_max=10000.0,
        update=_reanalyse,
    )
    use_auto_target: BoolProperty(
        name="Auto Target",
        description="Use the mesh's own area-weighted average density as the target",
        default=False,
        update=_reanalyse,
    )
    tolerance: FloatProperty(
        name="Tolerance",
        description="Percentage band around the target that still counts as on-model",
        default=10.0, min=0.0, max=100.0, subtype="PERCENTAGE",
        update=_reanalyse,
    )
    density_octaves: FloatProperty(
        name="Ramp Range",
        description="Doublings away from target that reach the end of the colour ramp",
        default=1.0, min=0.1, max=6.0,
        update=_redraw,
    )
    uv_layer_name: StringProperty(
        name="UV Map",
        description="UV map to analyse. Empty uses the active one",
        default="",
        update=_reanalyse,
    )
    selected_only: BoolProperty(
        name="Selected Faces Only",
        description="Restrict the analysis to the current face selection",
        default=False,
        update=_reanalyse,
    )
    respect_seams: BoolProperty(
        name="Respect Seams",
        description="Treat marked seams as island boundaries even if the UVs are welded",
        default=True,
        update=_reanalyse,
    )

    # -- planarity thresholds --------------------------------------------
    flat_stretch: FloatProperty(
        name="Flat Threshold",
        description=(
            "Worst area stretch a planar projection may cost before the island "
            "stops counting as flat. 1.05 is roughly an 18 degree cone"
        ),
        default=1.05, min=1.0, max=4.0,
        update=_reanalyse,
    )
    fit_tolerance: FloatProperty(
        name="Fit Tolerance",
        description=(
            "How far the UVs may drift from a perfect planar projection, as a "
            "fraction of the island's UV diagonal"
        ),
        default=0.02, min=0.0, max=1.0,
        update=_reanalyse,
    )
    signature_tolerance: FloatProperty(
        name="Stretch Signature",
        description=(
            "Fraction of a projection's predicted distortion that must show up "
            "in the UVs before a curved island is called an overreach"
        ),
        default=0.5, min=0.0, max=1.0,
        update=_reanalyse,
    )
    unit_scale: FloatProperty(
        name="Unit Scale",
        description="Scene units per metre. Follows the scene unit settings",
        default=1.0, min=1e-6,
        update=_reanalyse,
    )
    use_scene_unit_scale: BoolProperty(
        name="Use Scene Units",
        description="Take the unit scale from the scene's unit settings",
        default=True,
        update=_reanalyse,
    )

    # -- selection / report -----------------------------------------------
    select_threshold: FloatProperty(
        name="Threshold",
        description="Stress level above which a face is picked up by Select Stressed",
        default=0.25, min=0.0, max=1.0, subtype="FACTOR",
    )
    report_limit: IntProperty(
        name="Worst Islands",
        description="How many islands to list in the panel and report",
        default=5, min=1, max=64,
    )

    # -- derived helpers ---------------------------------------------------
    @property
    def texture_width(self):
        if self.texture_preset == "CUSTOM":
            return self.custom_width
        return int(self.texture_preset)

    @property
    def texture_height(self):
        if self.texture_preset == "CUSTOM":
            return self.custom_height
        return int(self.texture_preset)


def resolve_unit_scale(context, props):
    if props.use_scene_unit_scale:
        return max(float(context.scene.unit_settings.scale_length), 1e-6)
    return max(float(props.unit_scale), 1e-6)


classes = (TexelTesterSettings,)


def register():
    for cls in classes:
        bpy.utils.register_class(cls)
    bpy.types.Scene.texel_tester = bpy.props.PointerProperty(type=TexelTesterSettings)


def unregister():
    # Tolerate a half-finished register: Blender calls unregister on reload and
    # a raise here would strand the draw handlers.
    if hasattr(bpy.types.Scene, "texel_tester"):
        del bpy.types.Scene.texel_tester
    for cls in reversed(classes):
        try:
            bpy.utils.unregister_class(cls)
        except RuntimeError:
            pass
