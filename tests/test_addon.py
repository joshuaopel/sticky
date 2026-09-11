"""Import, registration, and pipeline tests driven through the Blender stubs."""

import math
import os
import sys
import types
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import blender_stubs  # noqa: E402

blender_stubs.install()

import texel_tester  # noqa: E402
from texel_tester import operators, props as props_mod, ui  # noqa: E402
from texel_tester.core import analysis as analysis_mod  # noqa: E402
from texel_tester.core import cache, extract, planarity  # noqa: E402
from texel_tester.draw import colors, overlay  # noqa: E402

from test_core import build  # noqa: E402


class FakeMatrix(list):
    """Row-major 4x4, indexable the way numpy and the add-on expect."""

    @staticmethod
    def identity():
        return FakeMatrix([
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])


def make_sample(faces, island_id):
    pos, uv, start, total = build(faces)
    island_id = np.array(island_id, dtype=np.int64)
    return extract.MeshSample(
        object_name="Cube",
        matrix=FakeMatrix.identity(),
        loop_pos=pos,
        loop_uv=uv,
        loop_start=start,
        loop_total=total,
        face_index=np.arange(len(start), dtype=np.int64),
        island_id=island_id,
        n_islands=int(island_id.max()) + 1,
        uv_layer_name="UVMap",
        is_editmode=False,
        face_selected=np.zeros(len(start), dtype=bool),
    )


class FakeProps:
    """The subset of the settings the analysis actually reads."""

    uv_layer_name = ""
    selected_only = False
    respect_seams = True
    texture_width = 1024
    texture_height = 1024
    unit_scale = 1.0
    target_density = 1024.0
    use_auto_target = False
    tolerance = 10.0
    flat_stretch = 1.05
    fit_tolerance = 0.02
    signature_tolerance = 0.5
    density_octaves = 1.0
    mode = "STRESS"
    ramp = "DEFAULT"
    opacity = 0.65


QUAD = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
QUAD_UV = [(0, 0), (1, 0), (1, 1), (0, 1)]


def run_analysis(faces, island_id, props=None, obj_name="Cube"):
    props = props or FakeProps()
    sample = make_sample(faces, island_id)
    sample.object_name = obj_name
    original = extract.sample_object
    analysis_mod.sample_object = lambda *args, **kwargs: sample
    try:
        return analysis_mod.analyse(object(), props)
    finally:
        analysis_mod.sample_object = original


class TestRegistration(unittest.TestCase):
    def test_register_and_unregister(self):
        texel_tester.register()
        self.assertTrue(hasattr(sys.modules["bpy"].types.Scene, "texel_tester"))
        self.assertEqual(len(sys.modules["bpy"].types.SpaceView3D.handlers), 2)
        self.assertEqual(len(sys.modules["bpy"].types.SpaceImageEditor.handlers), 2)
        self.assertIn(
            texel_tester._on_depsgraph_update,
            sys.modules["bpy"].app.handlers.depsgraph_update_post,
        )

        texel_tester.unregister()
        self.assertFalse(hasattr(sys.modules["bpy"].types.Scene, "texel_tester"))
        self.assertEqual(len(sys.modules["bpy"].types.SpaceView3D.handlers), 0)
        self.assertEqual(len(sys.modules["bpy"].types.SpaceImageEditor.handlers), 0)
        self.assertEqual(sys.modules["bpy"].app.handlers.depsgraph_update_post, [])

    def test_reregistering_does_not_stack_handlers(self):
        texel_tester.register()
        texel_tester.register()
        self.assertEqual(
            sys.modules["bpy"].app.handlers.depsgraph_update_post.count(
                texel_tester._on_depsgraph_update
            ),
            1,
        )
        texel_tester.unregister()

    def test_unregister_survives_being_called_twice(self):
        """Blender calls unregister on reload; a raise would strand handlers."""
        texel_tester.register()
        texel_tester.unregister()
        texel_tester.unregister()
        self.assertEqual(len(sys.modules["bpy"].types.SpaceView3D.handlers), 0)

    def test_panels_exist_for_both_editors(self):
        spaces = {cls.bl_space_type for cls in ui.classes}
        self.assertEqual(spaces, {"VIEW_3D", "IMAGE_EDITOR"})
        self.assertEqual(len(ui.classes), len(ui.PANELS) * len(ui.SPACES))
        for cls in ui.classes:
            self.assertEqual(cls.bl_category, "Texel Tester")
            self.assertTrue(callable(cls.draw))

    def test_subpanels_point_at_a_real_parent(self):
        idnames = {cls.bl_idname for cls in ui.classes}
        for cls in ui.classes:
            parent = getattr(cls, "bl_parent_id", None)
            if parent is not None:
                self.assertIn(parent, idnames)

    def test_operator_idnames_are_unique(self):
        idnames = [cls.bl_idname for cls in operators.classes]
        self.assertEqual(len(idnames), len(set(idnames)))
        for idname in idnames:
            self.assertTrue(idname.startswith("texel_tester."))

    def test_settings_expose_every_ui_property(self):
        settings = props_mod.TexelTesterSettings()
        for name in ("mode", "opacity", "target_density", "flat_stretch",
                     "fit_tolerance", "signature_tolerance", "tolerance",
                     "select_threshold", "report_limit", "live_face_limit"):
            self.assertTrue(hasattr(settings, name), name)
        self.assertEqual(settings.texture_width, 1024)
        self.assertEqual(settings.texture_height, 1024)


class TestPipeline(unittest.TestCase):
    def setUp(self):
        cache.clear()
        overlay.invalidate_batches()

    def test_flat_quad_on_target(self):
        analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        self.assertAlmostEqual(analysis.face_density[0], 1024.0, places=6)
        self.assertAlmostEqual(analysis.summary["mean_density"], 1024.0, places=6)
        self.assertAlmostEqual(analysis.summary["in_band_fraction"], 1.0)
        self.assertAlmostEqual(float(analysis.face_stress[0]), 0.0, places=9)
        self.assertEqual(analysis.summary["verdict_counts"][planarity.OPTIMAL], 1)

    def test_half_density_reads_one_octave_of_stress(self):
        half = [(u * 0.5, v * 0.5) for u, v in QUAD_UV]
        analysis = run_analysis([(QUAD, half)], [0])
        self.assertAlmostEqual(analysis.face_density[0], 512.0, places=6)
        self.assertAlmostEqual(float(analysis.face_stress[0]), 1.0, places=6)
        self.assertAlmostEqual(analysis.summary["in_band_fraction"], 0.0)

    def test_auto_target_centres_on_the_mesh(self):
        props = FakeProps()
        props.use_auto_target = True
        far = [(4, 0, 0), (5, 0, 0), (5, 1, 0), (4, 1, 0)]
        quarter = [(u * 0.5, v * 0.5) for u, v in QUAD_UV]
        analysis = run_analysis([(QUAD, QUAD_UV), (far, quarter)], [0, 1], props)
        self.assertAlmostEqual(analysis.target_density, (1024.0 + 512.0) / 2.0, places=4)

    def test_flipped_face_is_flagged(self):
        flipped = [(0, 0), (0, 1), (1, 1), (1, 0)]
        analysis = run_analysis([(QUAD, flipped)], [0])
        self.assertTrue(bool(analysis.face_flipped[0]))
        self.assertEqual(analysis.summary["flipped_faces"], 1)

    def test_overreach_island_carries_stress(self):
        left = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        right = [(1, 0, 1), (2, 0, 0), (2, 1, 0), (1, 1, 1)]
        uv_left = [(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)]
        uv_right = [(0.5, 0), (1, 0), (1, 0.5), (0.5, 0.5)]
        props = FakeProps()
        props.use_auto_target = True  # take density out of the picture
        analysis = run_analysis([(left, uv_left), (right, uv_right)], [0, 0], props)
        self.assertEqual(analysis.summary["verdict_counts"][planarity.OVERREACH], 1)
        # log2(sqrt(2)) = 0.5, so half an octave of stress from the projection.
        self.assertAlmostEqual(float(analysis.face_stress[0]), 0.5, places=5)

    def test_organic_island_is_not_penalised_for_curvature(self):
        left = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        right = [(1, 0, 1), (2, 0, 0), (2, 1, 0), (1, 1, 1)]
        run = math.hypot(1.0, 1.0)
        uv_left = [(0, 0), (run, 0), (run, 1), (0, 1)]
        uv_right = [(run, 0), (2 * run, 0), (2 * run, 1), (run, 1)]
        props = FakeProps()
        props.use_auto_target = True
        analysis = run_analysis([(left, uv_left), (right, uv_right)], [0, 0], props)
        self.assertEqual(analysis.summary["verdict_counts"][planarity.ORGANIC], 1)
        np.testing.assert_allclose(analysis.face_stress, [0.0, 0.0], atol=1e-9)

    def test_worst_islands_puts_overreach_first(self):
        slope = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        slope_b = [(1, 0, 1), (2, 0, 0), (2, 1, 0), (1, 1, 1)]
        flat = [(5, 0, 0), (6, 0, 0), (6, 1, 0), (5, 1, 0)]
        faces = [
            (slope, [(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)]),
            (slope_b, [(0.5, 0), (1, 0), (1, 0.5), (0.5, 0.5)]),
            (flat, QUAD_UV),
        ]
        analysis = run_analysis(faces, [0, 0, 1])
        ordered = analysis_mod.worst_islands(analysis, 2)
        self.assertEqual(ordered[0].verdict, planarity.OVERREACH)

    def test_settings_key_changes_with_settings(self):
        props = FakeProps()
        first = analysis_mod.settings_key(props, 1.0)
        props.texture_width = 2048
        self.assertNotEqual(first, analysis_mod.settings_key(props, 1.0))
        self.assertNotEqual(first, analysis_mod.settings_key(FakeProps(), 2.0))

    def test_summary_is_json_safe_scalars(self):
        analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        for key in ("mean_density", "max_anisotropy", "uv_coverage", "mean_stress"):
            self.assertIsInstance(analysis.summary[key], float)
        self.assertIsInstance(analysis.summary["flipped_faces"], int)


class TestOverlayColors(unittest.TestCase):
    def test_every_mode_produces_one_colour_per_face(self):
        left = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        faces = [(QUAD, QUAD_UV), (left, [(2, 0), (3, 0), (3, 1), (2, 1)])]
        analysis = run_analysis(faces, [0, 1])
        props = FakeProps()
        for mode, _label, _desc in props_mod.OVERLAY_MODES:
            props.mode = mode
            rgb = overlay.face_colors(analysis, props)
            self.assertEqual(rgb.shape, (analysis.n_faces, 3), mode)
            self.assertTrue(np.isfinite(rgb).all(), mode)
            self.assertTrue(((rgb >= 0.0) & (rgb <= 1.0)).all(), mode)

    def test_ramp_choice_changes_the_colours(self):
        half = [(u * 0.5, v * 0.5) for u, v in QUAD_UV]
        analysis = run_analysis([(QUAD, half)], [0])
        props = FakeProps()
        props.mode = "DENSITY"
        default = overlay.face_colors(analysis, props)
        props.ramp = "VIRIDIS"
        self.assertFalse(np.allclose(default, overlay.face_colors(analysis, props)))

    def test_batches_are_built_and_reused(self):
        analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        props = FakeProps()
        batch_3d, batch_uv = overlay.get_batches(analysis, props)
        self.assertIsNotNone(batch_3d)
        self.assertIsNotNone(batch_uv)
        # A quad fans into two triangles, so six vertices in each batch.
        self.assertEqual(len(batch_3d.content["pos"]), 6)
        self.assertEqual(len(batch_uv.content["pos"]), 6)
        self.assertIs(batch_3d, overlay.get_batches(analysis, props)[0])

        props.mode = "ISLANDS"
        self.assertIsNot(batch_3d, overlay.get_batches(analysis, props)[0])

    def test_uv_batch_sits_in_uv_space(self):
        analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        _, batch_uv = overlay.get_batches(analysis, FakeProps())
        positions = np.array(batch_uv.content["pos"])
        self.assertTrue((positions[:, 2] == 0.0).all())
        self.assertLessEqual(positions[:, :2].max(), 1.0 + 1e-6)

    def test_legend_entries_for_every_mode(self):
        analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        props = FakeProps()
        for mode, _label, _desc in props_mod.OVERLAY_MODES:
            props.mode = mode
            entries = overlay._legend_entries(props, analysis)
            for color, label in entries:
                self.assertEqual(len(color), 3, mode)
                self.assertIsInstance(label, str)

    def test_verdict_colours_cover_every_verdict(self):
        for verdict in planarity.VERDICTS:
            self.assertIn(verdict, colors.VERDICT_COLORS)
            self.assertIn(verdict, planarity.VERDICT_LABEL)
            self.assertIn(verdict, planarity.VERDICT_ADVICE)


class TestDrawCallbacks(unittest.TestCase):
    """Run the draw handlers against the stubs to prove they do not raise."""

    def setUp(self):
        cache.clear()
        overlay.invalidate_batches()
        overlay._REPORTED_ERRORS.clear()

        self.analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        self.props = FakeProps()
        self.props.show_overlay = True
        self.props.show_in_uv_editor = True
        self.props.show_legend = True
        self.props.show_island_labels = True

        bpy = sys.modules["bpy"]
        self.real_context = bpy.context
        bpy.context = types.SimpleNamespace(
            scene=types.SimpleNamespace(texel_tester=self.props),
            space_data=types.SimpleNamespace(mode="UV"),
            region=blender_stubs._Region(),
            mode="OBJECT",
        )
        self.real_targets = overlay.target_objects
        self.real_ensure = overlay.ensure_analysis
        overlay.target_objects = lambda context: ["Cube"]
        overlay.ensure_analysis = lambda context, obj, props, force=False: self.analysis

    def tearDown(self):
        bpy = sys.modules["bpy"]
        bpy.context = self.real_context
        overlay.target_objects = self.real_targets
        overlay.ensure_analysis = self.real_ensure

    def _run_all(self):
        overlay.draw_view3d()
        overlay.draw_uv_editor()
        overlay.draw_legend()
        overlay.draw_uv_labels()

    def test_every_callback_runs_clean(self):
        self._run_all()
        self.assertEqual(overlay._REPORTED_ERRORS, set())

    def test_every_mode_draws_without_error(self):
        for mode, _label, _description in props_mod.OVERLAY_MODES:
            self.props.mode = mode
            overlay.invalidate_batches()
            self._run_all()
        self.assertEqual(overlay._REPORTED_ERRORS, set())

    def test_overlay_toggle_stops_drawing(self):
        self.props.show_overlay = False
        self._run_all()
        batch_3d, _ = overlay.get_batches(self.analysis, self.props)
        self.assertEqual(batch_3d.draw_calls, [])

    def test_drawing_reaches_the_batches(self):
        overlay.draw_view3d()
        batch_3d, _ = overlay.get_batches(self.analysis, self.props)
        self.assertEqual(len(batch_3d.draw_calls), 1)

    def test_a_failing_callback_is_reported_once(self):
        def explode(context, props):
            raise RuntimeError("boom")

        real = overlay._visible_analyses
        overlay._visible_analyses = explode
        try:
            overlay.draw_view3d()
            overlay.draw_view3d()
            overlay.draw_view3d()
        finally:
            overlay._visible_analyses = real
        self.assertEqual(len(overlay._REPORTED_ERRORS), 1)

    def test_missing_scene_is_not_an_error(self):
        sys.modules["bpy"].context = types.SimpleNamespace(scene=None)
        self._run_all()
        self.assertEqual(overlay._REPORTED_ERRORS, set())


class TestCache(unittest.TestCase):
    def setUp(self):
        cache.clear()

    def test_store_then_get(self):
        analysis = run_analysis([(QUAD, QUAD_UV)], [0])
        self.assertTrue(cache.is_dirty("Cube"))
        cache.store("Cube", analysis)
        self.assertFalse(cache.is_dirty("Cube"))
        self.assertIs(cache.get("Cube"), analysis)

    def test_mark_dirty_and_drop(self):
        cache.store("Cube", run_analysis([(QUAD, QUAD_UV)], [0]))
        cache.mark_dirty("Cube")
        self.assertTrue(cache.is_dirty("Cube"))
        cache.drop("Cube")
        self.assertIsNone(cache.get("Cube"))

    def test_prune_drops_renamed_and_deleted_objects(self):
        cache.store("Cube", run_analysis([(QUAD, QUAD_UV)], [0]))
        cache.store("Wall", run_analysis([(QUAD, QUAD_UV)], [0], obj_name="Wall"))
        cache.mark_dirty("Cube")
        removed = cache.prune(["Wall"])
        self.assertEqual(removed, ["Cube"])
        self.assertIsNone(cache.get("Cube"))
        self.assertIsNotNone(cache.get("Wall"))
        self.assertFalse(cache.is_dirty("Wall"))


class TestTextHelpers(unittest.TestCase):
    def test_bar_is_fixed_width(self):
        for fraction in (0.0, 0.33, 1.0, 2.0, -1.0):
            self.assertEqual(len(ui.bar(fraction, 10)), 10)

    def test_wrap_keeps_every_word(self):
        text = planarity.VERDICT_ADVICE[planarity.OVERREACH]
        lines = ui._wrap(text, 20)
        self.assertEqual(" ".join(lines).split(), text.split())
        self.assertTrue(all(len(line) <= 25 for line in lines))


if __name__ == "__main__":
    unittest.main()
