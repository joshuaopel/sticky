"""Operators: analyse, inspect, select, and fix."""

import bmesh
import bpy
import numpy as np
from bpy.props import BoolProperty, EnumProperty
from bpy.types import Operator

from .core import analysis as analysis_mod
from .core import cache, metrics, planarity
from .draw import overlay
from .props import resolve_unit_scale


def _props(context):
    return context.scene.texel_tester


def _targets(context):
    return overlay.target_objects(context)


def _refresh(context, obj):
    """Force a fresh analysis, ignoring the live-update budget."""
    return overlay.ensure_analysis(context, obj, _props(context), force=True)


def _open_writable(obj):
    """(bmesh, writeback) for the object, valid in object or edit mode."""
    if obj.mode == "EDIT":
        bm = bmesh.from_edit_mesh(obj.data)

        def writeback():
            bmesh.update_edit_mesh(obj.data)

        return bm, writeback

    bm = bmesh.new()
    bm.from_mesh(obj.data)

    def writeback():
        bm.to_mesh(obj.data)
        obj.data.update()
        bm.free()

    return bm, writeback


def _uv_layer(bm, name):
    if name and name in bm.loops.layers.uv:
        return bm.loops.layers.uv[name]
    return bm.loops.layers.uv.active


def _island_selection(analysis, only_selected):
    """Islands to act on: the selected ones, or all of them."""
    if not only_selected:
        return analysis.islands
    selected = analysis.sample.face_selected
    return [i for i in analysis.islands if selected[i.face_ids].any()]


# --------------------------------------------------------------------------
# analysis
# --------------------------------------------------------------------------

class TEXEL_OT_analyze(Operator):
    bl_idname = "texel_tester.analyze"
    bl_label = "Analyze"
    bl_description = "Run the texel density and planarity analysis on the selection"
    bl_options = {"REGISTER"}

    @classmethod
    def poll(cls, context):
        return bool(overlay.target_objects(context))

    def execute(self, context):
        done, skipped = 0, []
        for obj in _targets(context):
            if _refresh(context, obj) is None:
                skipped.append(obj.name)
            else:
                done += 1
        if skipped:
            self.report(
                {"WARNING"},
                "No UV map on: " + ", ".join(skipped[:5])
                + (" ..." if len(skipped) > 5 else ""),
            )
        if not done:
            return {"CANCELLED"}
        self.report({"INFO"}, f"Analyzed {done} object(s)")
        return {"FINISHED"}


class TEXEL_OT_clear(Operator):
    bl_idname = "texel_tester.clear"
    bl_label = "Clear Results"
    bl_description = "Drop every cached analysis"
    bl_options = {"REGISTER"}

    def execute(self, context):
        cache.clear()
        overlay.invalidate_batches()
        return {"FINISHED"}


class TEXEL_OT_sample_density(Operator):
    bl_idname = "texel_tester.sample_density"
    bl_label = "Sample Density"
    bl_description = "Set the target density from the current face selection"
    bl_options = {"REGISTER", "UNDO"}

    @classmethod
    def poll(cls, context):
        return bool(overlay.target_objects(context))

    def execute(self, context):
        props = _props(context)
        weighted, total = 0.0, 0.0
        for obj in _targets(context):
            analysis = _refresh(context, obj)
            if analysis is None:
                continue
            mask = analysis.sample.face_selected
            if not mask.any():
                mask = np.ones(analysis.n_faces, dtype=bool)
            area = analysis.face_area[mask]
            weighted += float((analysis.face_density[mask] * area).sum())
            total += float(area.sum())

        if total <= 0.0:
            self.report({"WARNING"}, "Nothing to sample")
            return {"CANCELLED"}

        props.use_auto_target = False
        props.target_density = weighted / total
        self.report({"INFO"}, f"Target set to {props.target_density:.1f} px/unit")
        return {"FINISHED"}


# --------------------------------------------------------------------------
# selection
# --------------------------------------------------------------------------

class TEXEL_OT_select_stressed(Operator):
    bl_idname = "texel_tester.select_stressed"
    bl_label = "Select Stressed"
    bl_description = "Select faces whose stress exceeds the threshold"
    bl_options = {"REGISTER", "UNDO"}

    extend: BoolProperty(name="Extend", default=False)

    @classmethod
    def poll(cls, context):
        return context.mode == "EDIT_MESH"

    def execute(self, context):
        props = _props(context)
        context.tool_settings.mesh_select_mode = (False, False, True)
        picked = 0

        for obj in _targets(context):
            analysis = _refresh(context, obj)
            if analysis is None:
                continue
            bm = bmesh.from_edit_mesh(obj.data)
            bm.faces.ensure_lookup_table()
            if not self.extend:
                for face in bm.faces:
                    face.select = False

            over = analysis.face_stress > props.select_threshold
            for slot in np.flatnonzero(over):
                index = int(analysis.sample.face_index[slot])
                if index < len(bm.faces):
                    bm.faces[index].select = True
                    picked += 1
            bm.select_flush_mode()
            bmesh.update_edit_mesh(obj.data)

        self.report({"INFO"}, f"Selected {picked} face(s)")
        return {"FINISHED"}


class TEXEL_OT_select_verdict(Operator):
    bl_idname = "texel_tester.select_verdict"
    bl_label = "Select By Verdict"
    bl_description = "Select every island carrying a given planarity verdict"
    bl_options = {"REGISTER", "UNDO"}

    verdict: EnumProperty(
        name="Verdict",
        items=[(v, planarity.VERDICT_LABEL[v], planarity.VERDICT_ADVICE[v])
               for v in planarity.VERDICTS],
        default=planarity.OVERREACH,
    )
    extend: BoolProperty(name="Extend", default=False)

    @classmethod
    def poll(cls, context):
        return context.mode == "EDIT_MESH"

    def execute(self, context):
        context.tool_settings.mesh_select_mode = (False, False, True)
        islands = 0

        for obj in _targets(context):
            analysis = _refresh(context, obj)
            if analysis is None:
                continue
            bm = bmesh.from_edit_mesh(obj.data)
            bm.faces.ensure_lookup_table()
            if not self.extend:
                for face in bm.faces:
                    face.select = False

            for island in analysis.islands:
                if island.verdict != self.verdict:
                    continue
                islands += 1
                for slot in island.face_ids:
                    index = int(analysis.sample.face_index[slot])
                    if index < len(bm.faces):
                        bm.faces[index].select = True
            bm.select_flush_mode()
            bmesh.update_edit_mesh(obj.data)

        self.report(
            {"INFO"},
            f"Selected {islands} {planarity.VERDICT_LABEL[self.verdict].lower()} island(s)",
        )
        return {"FINISHED"}


# --------------------------------------------------------------------------
# fixes
# --------------------------------------------------------------------------

class TEXEL_OT_set_density(Operator):
    bl_idname = "texel_tester.set_density"
    bl_label = "Match Target Density"
    bl_description = (
        "Scale each island's UVs about its own centre until it hits the target "
        "texel density"
    )
    bl_options = {"REGISTER", "UNDO"}

    selected_islands_only: BoolProperty(
        name="Selected Islands Only",
        description="Only touch islands that have at least one selected face",
        default=True,
    )

    @classmethod
    def poll(cls, context):
        return bool(overlay.target_objects(context))

    def execute(self, context):
        props = _props(context)
        unit_scale = resolve_unit_scale(context, props)
        changed = 0

        for obj in _targets(context):
            analysis = _refresh(context, obj)
            if analysis is None:
                continue
            target = analysis.target_density
            bm, writeback = _open_writable(obj)
            uv_layer = _uv_layer(bm, props.uv_layer_name)
            if uv_layer is None:
                continue
            bm.faces.ensure_lookup_table()

            only_selected = self.selected_islands_only and obj.mode == "EDIT"
            for island in _island_selection(analysis, only_selected):
                ids = island.face_ids
                current = metrics.texel_density(
                    np.abs(analysis.face_uv_area[ids]).sum(),
                    analysis.face_area[ids].sum(),
                    props.texture_width, props.texture_height,
                    unit_scale=unit_scale,
                )
                current = float(current)
                if current <= 1e-9:
                    continue
                factor = target / current
                if abs(factor - 1.0) < 1e-6:
                    continue

                loops = self._island_loops(bm, analysis, ids, uv_layer)
                if not loops:
                    continue
                centre = np.mean([tuple(loop[uv_layer].uv) for loop in loops], axis=0)
                for loop in loops:
                    uv = loop[uv_layer].uv
                    uv.x = centre[0] + (uv.x - centre[0]) * factor
                    uv.y = centre[1] + (uv.y - centre[1]) * factor
                changed += 1

            writeback()
            cache.mark_dirty(obj.name)

        overlay.invalidate_batches()
        self.report({"INFO"}, f"Rescaled {changed} island(s)")
        return {"FINISHED"} if changed else {"CANCELLED"}

    @staticmethod
    def _island_loops(bm, analysis, face_slots, uv_layer):
        loops = []
        for slot in face_slots:
            index = int(analysis.sample.face_index[slot])
            if index < len(bm.faces):
                loops.extend(bm.faces[index].loops)
        return loops


class TEXEL_OT_planar_project(Operator):
    bl_idname = "texel_tester.planar_project"
    bl_label = "Planar Project Island"
    bl_description = (
        "Re-project each island along its own area-weighted average normal, at "
        "the target texel density, leaving it where it sits in the UV space"
    )
    bl_options = {"REGISTER", "UNDO"}

    selected_islands_only: BoolProperty(
        name="Selected Islands Only", default=True,
    )
    candidates_only: BoolProperty(
        name="Planar Candidates Only",
        description="Skip islands that are already planar or too curved to project",
        default=True,
    )

    @classmethod
    def poll(cls, context):
        return bool(overlay.target_objects(context))

    def execute(self, context):
        props = _props(context)
        unit_scale = resolve_unit_scale(context, props)
        projected, skipped = 0, 0

        for obj in _targets(context):
            analysis = _refresh(context, obj)
            if analysis is None:
                continue
            matrix = np.array(obj.matrix_world, dtype=np.float64)
            bm, writeback = _open_writable(obj)
            uv_layer = _uv_layer(bm, props.uv_layer_name)
            if uv_layer is None:
                continue
            bm.faces.ensure_lookup_table()

            only_selected = self.selected_islands_only and obj.mode == "EDIT"
            for island in _island_selection(analysis, only_selected):
                if self.candidates_only and island.verdict != planarity.CANDIDATE:
                    skipped += 1
                    continue
                if self._project(bm, analysis, island, uv_layer, matrix,
                                 props, unit_scale):
                    projected += 1

            writeback()
            cache.mark_dirty(obj.name)

        overlay.invalidate_batches()
        if not projected:
            self.report(
                {"WARNING"},
                "Nothing projected"
                + (f"; {skipped} island(s) were not planar candidates" if skipped else ""),
            )
            return {"CANCELLED"}
        self.report({"INFO"}, f"Projected {projected} island(s)")
        return {"FINISHED"}

    @staticmethod
    def _project(bm, analysis, island, uv_layer, matrix, props, unit_scale):
        normal = np.asarray(island.normal, dtype=np.float64)
        tangent, bitangent = planarity.orthonormal_basis(normal)

        loops, points = [], []
        for slot in island.face_ids:
            index = int(analysis.sample.face_index[slot])
            if index >= len(bm.faces):
                continue
            for loop in bm.faces[index].loops:
                world = matrix[:3, :3] @ np.asarray(loop.vert.co) + matrix[:3, 3]
                loops.append(loop)
                points.append((float(world @ tangent), float(world @ bitangent)))

        if len(loops) < 3:
            return False
        points = np.asarray(points)

        # Area the projection lands on, which sets the scale needed to hit the
        # requested texel density.
        cos = np.abs(analysis.face_normal[island.face_ids] @ normal)
        projected_area = float((analysis.face_area[island.face_ids] * cos).sum())
        geo_area = float(analysis.face_area[island.face_ids].sum())
        pixels = projected_area * props.texture_width * props.texture_height
        if pixels <= 1e-12 or geo_area <= 1e-12:
            return False
        scale = analysis.target_density * np.sqrt(geo_area) * unit_scale / np.sqrt(pixels)

        scaled = points * scale
        # Keep the island where the artist left it in UV space.
        old_centre = np.asarray(island.uv_center, dtype=np.float64)
        new_centre = (scaled.min(axis=0) + scaled.max(axis=0)) * 0.5
        offset = old_centre - new_centre

        for loop, point in zip(loops, scaled + offset):
            loop[uv_layer].uv = (float(point[0]), float(point[1]))
        return True


# --------------------------------------------------------------------------
# report
# --------------------------------------------------------------------------

class TEXEL_OT_report(Operator):
    bl_idname = "texel_tester.report"
    bl_label = "Write Report"
    bl_description = "Write a full breakdown to a text block in this file"
    bl_options = {"REGISTER"}

    @classmethod
    def poll(cls, context):
        return bool(overlay.target_objects(context))

    def execute(self, context):
        props = _props(context)
        lines = ["Texel Tester report", "=" * 60, ""]
        lines.append(
            f"Texture {props.texture_width} x {props.texture_height}"
            f"   tolerance +/-{props.tolerance:.0f}%"
        )
        lines.append("")

        any_object = False
        for obj in _targets(context):
            analysis = _refresh(context, obj)
            if analysis is None:
                lines.append(f"{obj.name}: no UV map")
                continue
            any_object = True
            lines.extend(self._object_lines(obj, analysis, props))

        if not any_object:
            self.report({"WARNING"}, "Nothing analysed")
            return {"CANCELLED"}

        text = bpy.data.texts.get("TexelTester Report")
        if text is None:
            text = bpy.data.texts.new("TexelTester Report")
        text.clear()
        text.write("\n".join(lines))
        self.report({"INFO"}, "Report written to text block 'TexelTester Report'")
        return {"FINISHED"}

    @staticmethod
    def _object_lines(obj, analysis, props):
        summary = analysis.summary
        lines = [
            f"{obj.name}  (UV map: {summary['uv_layer']})",
            "-" * 60,
            f"  faces {summary['faces']}   islands {summary['islands']}",
            f"  target density   {summary['target_density']:.1f} px/unit",
            f"  mean density     {summary['mean_density']:.1f} px/unit",
            f"  density range    {summary['min_density']:.1f} - {summary['max_density']:.1f}",
            f"  within tolerance {summary['in_band_fraction'] * 100:.1f}% of surface area",
            f"  mean stretch     {summary['mean_anisotropy']:.2f}x"
            f"   (worst {summary['max_anisotropy']:.2f}x)",
            f"  flipped faces    {summary['flipped_faces']}",
            f"  UV coverage      {summary['uv_coverage'] * 100:.1f}% of the 0-1 space",
            "",
            "  Planarity",
        ]
        for verdict in planarity.VERDICTS:
            count = summary["verdict_counts"][verdict]
            if count:
                lines.append(
                    f"    {planarity.VERDICT_LABEL[verdict]:<18} {count:>4} island(s)"
                )
        lines.append("")
        lines.append(f"  Worst {props.report_limit} islands")
        for island in analysis_mod.worst_islands(analysis, props.report_limit):
            lines.append(
                f"    island {island.index:<4} {planarity.VERDICT_LABEL[island.verdict]:<18}"
                f" {island.density:>8.1f} px/u  cone {island.cone_angle:5.1f} deg"
                f"  projection cost {island.projection_stretch_max:4.2f}x"
                f"  fit {island.planar_error:.4f}"
            )
            lines.append(f"        {planarity.VERDICT_ADVICE[island.verdict]}")
        lines.append("")
        return lines


classes = (
    TEXEL_OT_analyze,
    TEXEL_OT_clear,
    TEXEL_OT_sample_density,
    TEXEL_OT_select_stressed,
    TEXEL_OT_select_verdict,
    TEXEL_OT_set_density,
    TEXEL_OT_planar_project,
    TEXEL_OT_report,
)


def register():
    for cls in classes:
        bpy.utils.register_class(cls)


def unregister():
    for cls in reversed(classes):
        try:
            bpy.utils.unregister_class(cls)
        except RuntimeError:
            pass
