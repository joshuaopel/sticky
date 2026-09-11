"""End-to-end check against a real Blender.

Unlike the unittest suite, this one drives actual bmesh data and the operators.
Run it from the repository root::

    blender --background --factory-startup --python tests/blender_smoke.py

It exits non-zero on the first failure so it can be wired into CI.
"""

import os
import sys
import traceback

import bpy

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import texel_tester  # noqa: E402
from texel_tester.core import analysis as analysis_mod  # noqa: E402
from texel_tester.core import cache, planarity  # noqa: E402
from texel_tester.draw import overlay  # noqa: E402

FAILURES = []
SKIPS = []
CHECKS = 0


def check(condition, message):
    global CHECKS
    CHECKS += 1
    if not condition:
        FAILURES.append(message)
        print(f"  FAIL  {message}")
    else:
        print(f"  ok    {message}")


def skip(message):
    """Record something background Blender cannot do, without failing the run."""
    SKIPS.append(message)
    print(f"  skip  {message}")


def has_gpu_context():
    """Background Blender usually has no GPU, so batch building cannot be tested."""
    try:
        import gpu

        gpu.shader.from_builtin("FLAT_COLOR")
        return True
    except Exception:  # noqa: BLE001 - any failure means no usable context
        return False


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mesh(name, verts, faces, uvs):
    """Build a mesh with explicit per-corner UVs and link it to the scene."""
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    uv_layer = mesh.uv_layers.new(name="UVMap")
    flat = [uv for face_uvs in uvs for uv in face_uvs]
    for index, uv in enumerate(flat):
        uv_layer.data[index].uv = uv
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    return obj


def analyse(obj, **overrides):
    props = bpy.context.scene.texel_tester
    for key, value in overrides.items():
        setattr(props, key, value)
    cache.mark_all_dirty()
    return analysis_mod.analyse(obj, props, unit_scale=1.0)


ROOF_VERTS = [
    (0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0), (2, 0, 0), (2, 1, 0),
]
ROOF_FACES = [(0, 1, 2, 3), (1, 4, 5, 2)]


def test_flat_plane_is_optimal():
    reset()
    texel_tester.register()
    obj = make_mesh(
        "Plane",
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
        [(0, 1, 2, 3)],
        [[(0, 0), (1, 0), (1, 1), (0, 1)]],
    )
    result = analyse(obj, texture_preset="1024", target_density=1024.0,
                     use_auto_target=False)
    check(result is not None, "plane analysed")
    check(result.sample.n_islands == 1, f"plane is one island (got {result.sample.n_islands})")
    check(abs(result.face_density[0] - 1024.0) < 1e-3,
          f"plane density is 1024 px/u (got {result.face_density[0]:.2f})")
    check(result.islands[0].verdict == planarity.OPTIMAL,
          f"plane verdict is optimal (got {result.islands[0].verdict})")
    texel_tester.unregister()


def test_projected_roof_is_overreach():
    reset()
    texel_tester.register()
    obj = make_mesh(
        "RoofProjected", ROOF_VERTS, ROOF_FACES,
        [[(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)],
         [(0.5, 0), (1, 0), (1, 0.5), (0.5, 0.5)]],
    )
    result = analyse(obj, use_auto_target=True)
    check(result.sample.n_islands == 1,
          f"projected roof welds into one island (got {result.sample.n_islands})")
    island = result.islands[0]
    check(island.verdict == planarity.OVERREACH,
          f"projected roof is an overreach (got {island.verdict})")
    check(abs(island.cone_angle - 45.0) < 0.5,
          f"roof cone angle is 45 deg (got {island.cone_angle:.2f})")
    check(abs(island.projection_stretch_max - 2 ** 0.5) < 1e-3,
          f"roof projection cost is 1.41x (got {island.projection_stretch_max:.3f})")
    texel_tester.unregister()


def test_unfolded_roof_is_organic():
    reset()
    texel_tester.register()
    run = 2 ** 0.5
    obj = make_mesh(
        "RoofUnfolded", ROOF_VERTS, ROOF_FACES,
        [[(0, 0), (run, 0), (run, 1), (0, 1)],
         [(run, 0), (2 * run, 0), (2 * run, 1), (run, 1)]],
    )
    result = analyse(obj, use_auto_target=True)
    island = result.islands[0]
    check(island.verdict == planarity.ORGANIC,
          f"unfolded roof is organic (got {island.verdict})")
    check(island.measured_stretch < 1.01,
          f"unfolded roof is conformal (got {island.measured_stretch:.3f})")
    texel_tester.unregister()


def test_cube_project_gives_six_islands():
    reset()
    texel_tester.register()
    bpy.ops.mesh.primitive_cube_add(size=2.0)
    obj = bpy.context.active_object
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    try:
        bpy.ops.uv.cube_project(cube_size=1.0)
    except RuntimeError as error:
        bpy.ops.object.mode_set(mode="OBJECT")
        texel_tester.unregister()
        skip(f"uv.cube_project needs a viewport context: {error}")
        return
    bpy.ops.object.mode_set(mode="OBJECT")

    result = analyse(obj, use_auto_target=True)
    check(result.sample.n_islands == 6,
          f"cube project makes six islands (got {result.sample.n_islands})")
    verdicts = {island.verdict for island in result.islands}
    check(verdicts == {planarity.OPTIMAL},
          f"every cube face is optimal planar (got {verdicts})")
    check(result.summary["flipped_faces"] == 0, "no flipped faces on a cube project")
    texel_tester.unregister()


def test_sphere_unwrap_is_not_flagged_as_planar():
    reset()
    texel_tester.register()
    bpy.ops.mesh.primitive_uv_sphere_add(segments=16, ring_count=8)
    obj = bpy.context.active_object
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    try:
        bpy.ops.uv.sphere_project()
    except RuntimeError as error:
        bpy.ops.object.mode_set(mode="OBJECT")
        texel_tester.unregister()
        skip(f"uv.sphere_project needs a viewport context: {error}")
        return
    bpy.ops.object.mode_set(mode="OBJECT")

    result = analyse(obj, use_auto_target=True)
    counts = result.summary["verdict_counts"]
    check(counts[planarity.OVERREACH] == 0,
          f"a sphere projection is not called planar (got {counts})")
    check(result.summary["max_anisotropy"] > 1.0,
          "a sphere projection shows some stretch")
    texel_tester.unregister()


def test_set_density_hits_the_target():
    reset()
    texel_tester.register()
    obj = make_mesh(
        "Half",
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
        [(0, 1, 2, 3)],
        [[(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)]],
    )
    props = bpy.context.scene.texel_tester
    props.texture_preset = "1024"
    props.use_auto_target = False
    props.target_density = 1024.0
    cache.mark_all_dirty()

    before = analyse(obj)
    check(abs(before.face_density[0] - 512.0) < 1e-3,
          f"starts at half density (got {before.face_density[0]:.2f})")

    bpy.ops.texel_tester.set_density(selected_islands_only=False)
    after = analyse(obj)
    check(abs(after.face_density[0] - 1024.0) < 1.0,
          f"rescaled to the target (got {after.face_density[0]:.2f})")
    texel_tester.unregister()


def test_planar_project_fixes_a_candidate():
    reset()
    texel_tester.register()
    # Flat island whose UVs are not an affine image of its projection.
    obj = make_mesh(
        "Warped",
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0), (2, 0, 0), (2, 1, 0)],
        [(0, 1, 2, 3), (1, 4, 5, 2)],
        [[(0, 0), (0.5, 0), (0.5, 1), (0, 1)],
         [(0.5, 0), (1, 0), (1, 0.35), (0.5, 1)]],
    )
    props = bpy.context.scene.texel_tester
    props.use_auto_target = False
    props.target_density = 1024.0
    cache.mark_all_dirty()

    before = analyse(obj)
    check(before.islands[0].verdict == planarity.CANDIDATE,
          f"warped flat island is a candidate (got {before.islands[0].verdict})")

    bpy.ops.texel_tester.planar_project(
        selected_islands_only=False, candidates_only=True
    )
    after = analyse(obj)
    check(after.islands[0].verdict == planarity.OPTIMAL,
          f"projecting makes it optimal (got {after.islands[0].verdict})")
    check(abs(after.islands[0].density - 1024.0) < 1.0,
          f"projection lands on the target density (got {after.islands[0].density:.2f})")
    texel_tester.unregister()


def test_selection_operators():
    reset()
    texel_tester.register()
    obj = make_mesh(
        "Mixed", ROOF_VERTS, ROOF_FACES,
        [[(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)],
         [(0.5, 0), (1, 0), (1, 0.5), (0.5, 0.5)]],
    )
    props = bpy.context.scene.texel_tester
    props.use_auto_target = True
    props.select_threshold = 0.1
    cache.mark_all_dirty()

    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="DESELECT")
    bpy.ops.texel_tester.select_verdict(verdict=planarity.OVERREACH)
    bpy.ops.object.mode_set(mode="OBJECT")
    selected = sum(1 for face in obj.data.polygons if face.select)
    check(selected == 2, f"both roof faces selected by verdict (got {selected})")

    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="DESELECT")
    bpy.ops.texel_tester.select_stressed()
    bpy.ops.object.mode_set(mode="OBJECT")
    stressed = sum(1 for face in obj.data.polygons if face.select)
    check(stressed == 2, f"both roof faces selected by stress (got {stressed})")
    texel_tester.unregister()


def test_report_writes_a_text_block():
    reset()
    texel_tester.register()
    make_mesh(
        "Plane",
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
        [(0, 1, 2, 3)],
        [[(0, 0), (1, 0), (1, 1), (0, 1)]],
    )
    bpy.ops.texel_tester.report()
    text = bpy.data.texts.get("TexelTester Report")
    check(text is not None, "report text block created")
    if text is not None:
        body = text.as_string()
        check("Texel Tester report" in body, "report has a header")
        check("Planarity" in body, "report has a planarity section")
    texel_tester.unregister()


def test_edit_mode_analysis_sees_live_edits():
    reset()
    texel_tester.register()
    obj = make_mesh(
        "Live",
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
        [(0, 1, 2, 3)],
        [[(0, 0), (1, 0), (1, 1), (0, 1)]],
    )
    props = bpy.context.scene.texel_tester
    props.use_auto_target = False
    props.target_density = 1024.0
    cache.mark_all_dirty()

    bpy.ops.object.mode_set(mode="EDIT")
    import bmesh

    bm = bmesh.from_edit_mesh(obj.data)
    uv_layer = bm.loops.layers.uv.active
    for face in bm.faces:
        for loop in face.loops:
            loop[uv_layer].uv = loop[uv_layer].uv * 0.5
    bmesh.update_edit_mesh(obj.data)

    result = analyse(obj)
    check(result is not None, "edit-mode analysis returns a result")
    check(abs(result.face_density[0] - 512.0) < 1e-3,
          f"edit-mode analysis sees the live UVs (got {result.face_density[0]:.2f})")
    bpy.ops.object.mode_set(mode="OBJECT")
    texel_tester.unregister()


def test_overlay_batches_build_on_a_real_gpu_module():
    if not has_gpu_context():
        skip("no GPU context in this Blender, overlay batches not exercised")
        return
    reset()
    texel_tester.register()
    obj = make_mesh(
        "Batched",
        [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)],
        [(0, 1, 2, 3)],
        [[(0, 0), (1, 0), (1, 1), (0, 1)]],
    )
    props = bpy.context.scene.texel_tester
    result = analyse(obj)
    for mode, _label, _description in texel_tester.props.OVERLAY_MODES:
        props.mode = mode
        overlay.invalidate_batches()
        try:
            batch_3d, batch_uv = overlay.get_batches(result, props)
            built = batch_3d is not None and batch_uv is not None
        except Exception as error:  # noqa: BLE001 - reported, not swallowed
            built = False
            print(f"        {mode}: {error}")
        check(built, f"batches build in {mode} mode")
    texel_tester.unregister()


TESTS = (
    test_flat_plane_is_optimal,
    test_projected_roof_is_overreach,
    test_unfolded_roof_is_organic,
    test_cube_project_gives_six_islands,
    test_sphere_unwrap_is_not_flagged_as_planar,
    test_set_density_hits_the_target,
    test_planar_project_fixes_a_candidate,
    test_selection_operators,
    test_report_writes_a_text_block,
    test_edit_mode_analysis_sees_live_edits,
    test_overlay_batches_build_on_a_real_gpu_module,
)


def main():
    for test in TESTS:
        print(f"\n{test.__name__}")
        try:
            test()
        except Exception:  # noqa: BLE001 - a crash is a failure, keep going
            FAILURES.append(f"{test.__name__} raised")
            traceback.print_exc()

    print("\n" + "=" * 60)
    for message in SKIPS:
        print(f"skipped: {message}")
    if FAILURES:
        print(f"{len(FAILURES)} failure(s) out of {CHECKS} checks:")
        for failure in FAILURES:
            print(f"  - {failure}")
        sys.exit(1)
    print(f"All {CHECKS} checks passed, {len(SKIPS)} skipped.")
    sys.exit(0)


if __name__ == "__main__":
    main()
