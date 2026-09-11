"""Unit tests for the bpy-free half of Texel Tester.

Run with plain python, no Blender needed::

    python3 -m unittest discover -s tests -v
"""

import math
import os
import sys
import unittest

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from texel_tester.core import metrics, planarity  # noqa: E402


def build(faces):
    """Turn ``[(positions, uvs), ...]`` into the flat loop-array layout."""
    loop_pos, loop_uv, loop_start, loop_total = [], [], [], []
    cursor = 0
    for positions, uvs in faces:
        loop_start.append(cursor)
        loop_total.append(len(positions))
        loop_pos.extend(positions)
        loop_uv.extend(uvs)
        cursor += len(positions)
    return (
        np.array(loop_pos, dtype=np.float64),
        np.array(loop_uv, dtype=np.float64),
        np.array(loop_start, dtype=np.int64),
        np.array(loop_total, dtype=np.int64),
    )


UNIT_QUAD = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
UNIT_UV = [(0, 0), (1, 0), (1, 1), (0, 1)]


class TestAreas(unittest.TestCase):
    def test_unit_quad(self):
        pos, uv, start, total = build([(UNIT_QUAD, UNIT_UV)])
        normal, area = metrics.face_normals_and_areas(pos, start, total)
        self.assertAlmostEqual(area[0], 1.0)
        np.testing.assert_allclose(normal[0], [0, 0, 1], atol=1e-12)
        self.assertAlmostEqual(metrics.face_uv_areas(uv, start, total)[0], 1.0)

    def test_triangle_area(self):
        tri = [(0, 0, 0), (2, 0, 0), (0, 3, 0)]
        pos, uv, start, total = build([(tri, [(0, 0), (2, 0), (0, 3)])])
        _, area = metrics.face_normals_and_areas(pos, start, total)
        self.assertAlmostEqual(area[0], 3.0)

    def test_flipped_uv_is_negative(self):
        flipped = [(0, 0), (0, 1), (1, 1), (1, 0)]
        pos, uv, start, total = build([(UNIT_QUAD, flipped)])
        self.assertLess(metrics.face_uv_areas(uv, start, total)[0], 0.0)

    def test_ngon_matches_split_quads(self):
        ngon = [(0, 0, 0), (2, 0, 0), (2, 1, 0), (1, 1, 0), (0, 1, 0)]
        pos, uv, start, total = build([(ngon, [(p[0], p[1]) for p in ngon])])
        _, area = metrics.face_normals_and_areas(pos, start, total)
        self.assertAlmostEqual(area[0], 2.0)

    def test_mixed_face_sizes(self):
        tri = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        pos, uv, start, total = build(
            [(UNIT_QUAD, UNIT_UV), (tri, [(0, 0), (1, 0), (0, 1)])]
        )
        _, area = metrics.face_normals_and_areas(pos, start, total)
        np.testing.assert_allclose(area, [1.0, 0.5])


class TestDensity(unittest.TestCase):
    def test_one_to_one(self):
        """A 1m quad holding the full 0-1 UV range on a 1k map is 1024 px/m."""
        density = metrics.texel_density(np.array([1.0]), np.array([1.0]), 1024, 1024)
        self.assertAlmostEqual(density[0], 1024.0)

    def test_half_uv_halves_density(self):
        density = metrics.texel_density(np.array([0.25]), np.array([1.0]), 1024, 1024)
        self.assertAlmostEqual(density[0], 512.0)

    def test_non_square_texture(self):
        density = metrics.texel_density(np.array([1.0]), np.array([1.0]), 2048, 512)
        self.assertAlmostEqual(density[0], 1024.0)

    def test_unit_scale(self):
        """A scene scaled so one Blender unit is 2m halves texels per metre."""
        density = metrics.texel_density(
            np.array([1.0]), np.array([1.0]), 1024, 1024, unit_scale=2.0
        )
        self.assertAlmostEqual(density[0], 512.0)


class TestAnisotropy(unittest.TestCase):
    def test_conformal_is_one(self):
        pos, uv, start, total = build([(UNIT_QUAD, UNIT_UV)])
        ratio = metrics.face_anisotropy(pos, uv, start, total)
        self.assertAlmostEqual(ratio[0], 1.0, places=9)

    def test_uniform_scale_stays_conformal(self):
        scaled = [(u * 4, v * 4) for u, v in UNIT_UV]
        pos, uv, start, total = build([(UNIT_QUAD, scaled)])
        ratio = metrics.face_anisotropy(pos, uv, start, total)
        self.assertAlmostEqual(ratio[0], 1.0, places=9)

    def test_stretched_uv_reports_ratio(self):
        stretched = [(u * 3, v) for u, v in UNIT_UV]
        pos, uv, start, total = build([(UNIT_QUAD, stretched)])
        ratio = metrics.face_anisotropy(pos, uv, start, total)
        self.assertAlmostEqual(ratio[0], 3.0, places=9)

    def test_degenerate_face_does_not_explode(self):
        degenerate = [(0, 0, 0), (0, 0, 0), (0, 0, 0)]
        pos, uv, start, total = build([(degenerate, [(0, 0), (0, 0), (0, 0)])])
        ratio = metrics.face_anisotropy(pos, uv, start, total)
        self.assertTrue(np.isfinite(ratio).all())


def run_islands(faces, island_id, **kwargs):
    pos, uv, start, total = build(faces)
    normal, area = metrics.face_normals_and_areas(pos, start, total)
    uv_area = metrics.face_uv_areas(uv, start, total)
    aniso = metrics.face_anisotropy(pos, uv, start, total)
    island_id = np.array(island_id, dtype=np.int64)
    return planarity.analyse_islands(
        pos, uv, start, total, normal, area, uv_area, aniso,
        island_id, int(island_id.max()) + 1, **kwargs
    )


class TestPlanarity(unittest.TestCase):
    def test_flat_planar_mapped_is_optimal(self):
        islands, stretch, error = run_islands([(UNIT_QUAD, UNIT_UV)], [0])
        self.assertEqual(islands[0].verdict, planarity.OPTIMAL)
        self.assertAlmostEqual(islands[0].projection_stretch_max, 1.0, places=6)
        self.assertLess(islands[0].planar_error, 1e-9)
        self.assertAlmostEqual(islands[0].coherence, 1.0, places=9)

    def test_affine_uv_is_still_planar(self):
        """Rotating, scaling and skewing a planar map keeps it planar."""
        angle = math.radians(37.0)
        cos, sin = math.cos(angle), math.sin(angle)
        transformed = [
            (0.3 + 2.0 * (u * cos - v * sin) + 0.4 * v, 0.1 + 1.3 * (u * sin + v * cos))
            for u, v in UNIT_UV
        ]
        islands, _, _ = run_islands([(UNIT_QUAD, transformed)], [0])
        self.assertEqual(islands[0].verdict, planarity.OPTIMAL)
        self.assertLess(islands[0].planar_error, 1e-9)
        self.assertGreater(islands[0].skew, 1.0)  # the skew is detected

    def test_flat_but_warped_uv_is_a_candidate(self):
        """A flat island whose UVs are not an affine image wants projecting."""
        quad_a = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        quad_b = [(1, 0, 0), (2, 0, 0), (2, 1, 0), (1, 1, 0)]
        uv_a = [(0, 0), (0.5, 0), (0.5, 1), (0, 1)]
        uv_b = [(0.5, 0), (1, 0), (1, 0.35), (0.5, 1)]  # pinched corner
        islands, _, _ = run_islands([(quad_a, uv_a), (quad_b, uv_b)], [0, 0])
        self.assertEqual(islands[0].verdict, planarity.CANDIDATE)
        self.assertGreater(islands[0].planar_error, 0.02)

    def test_curved_island_planar_mapped_is_overreach(self):
        """A roof projected from above: the classic texel-stretching mistake."""
        left = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        right = [(1, 0, 1), (2, 0, 0), (2, 1, 0), (1, 1, 1)]
        # UVs are the top-down projection: X and Y straight into U and V.
        uv_left = [(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)]
        uv_right = [(0.5, 0), (1, 0), (1, 0.5), (0.5, 0.5)]
        islands, stretch, _ = run_islands(
            [(left, uv_left), (right, uv_right)], [0, 0]
        )
        self.assertEqual(islands[0].verdict, planarity.OVERREACH)
        # Each 45 degree slope loses sqrt(2) of its area to the projection.
        self.assertAlmostEqual(islands[0].projection_stretch_max, math.sqrt(2.0), places=3)
        np.testing.assert_allclose(stretch, [math.sqrt(2.0)] * 2, rtol=1e-3)
        # And the UVs really do carry that predicted stretch.
        self.assertAlmostEqual(islands[0].measured_stretch, math.sqrt(2.0), places=6)
        self.assertGreater(islands[0].stretch_signature, 0.95)

    def test_curved_island_unwrapped_is_organic(self):
        left = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        right = [(1, 0, 1), (2, 0, 0), (2, 1, 0), (1, 1, 1)]
        # Unfolded flat, so each face keeps its true length in UV space.
        run = math.hypot(1.0, 1.0)
        uv_left = [(0, 0), (run, 0), (run, 1), (0, 1)]
        uv_right = [(run, 0), (2 * run, 0), (2 * run, 1), (run, 1)]
        islands, _, _ = run_islands([(left, uv_left), (right, uv_right)], [0, 0])
        # The unfold is an exact affine image of the top-down projection, so the
        # residual cannot separate it. The absent stretch signature can.
        self.assertLess(islands[0].planar_error, 1e-9)
        self.assertAlmostEqual(islands[0].measured_stretch, 1.0, places=6)
        self.assertAlmostEqual(islands[0].stretch_signature, 0.0, places=6)
        self.assertEqual(islands[0].verdict, planarity.ORGANIC)

    def test_cone_angle_of_a_roof(self):
        left = [(0, 0, 0), (1, 0, 1), (1, 1, 1), (0, 1, 0)]
        right = [(1, 0, 1), (2, 0, 0), (2, 1, 0), (1, 1, 1)]
        islands, _, _ = run_islands(
            [(left, [(0, 0), (1, 0), (1, 1), (0, 1)]),
             (right, [(1, 0), (2, 0), (2, 1), (1, 1)])], [0, 0]
        )
        self.assertAlmostEqual(islands[0].cone_angle, 45.0, places=4)

    def test_islands_are_independent(self):
        far = [(10, 0, 0), (11, 0, 0), (11, 1, 0), (10, 1, 0)]
        islands, _, _ = run_islands(
            [(UNIT_QUAD, UNIT_UV), (far, UNIT_UV)], [0, 1]
        )
        self.assertEqual(len(islands), 2)
        self.assertEqual(islands[1].face_ids.tolist(), [1])

    def test_thresholds_move_the_verdict(self):
        s = math.tan(math.radians(10.0))
        left = [(0, 0, 0), (1, 0, s), (1, 1, s), (0, 1, 0)]
        right = [(1, 0, s), (2, 0, 0), (2, 1, 0), (1, 1, s)]
        faces = [(left, [(0, 0), (0.5, 0), (0.5, 0.5), (0, 0.5)]),
                 (right, [(0.5, 0), (1, 0), (1, 0.5), (0.5, 0.5)])]
        strict, _, _ = run_islands(faces, [0, 0], flat_stretch=1.001)
        loose, _, _ = run_islands(faces, [0, 0], flat_stretch=1.5)
        self.assertEqual(strict[0].verdict, planarity.OVERREACH)
        self.assertEqual(loose[0].verdict, planarity.OPTIMAL)


class TestBasis(unittest.TestCase):
    def test_basis_is_orthonormal(self):
        for normal in ([0, 0, 1], [0, 1, 0], [0.577, 0.577, 0.577]):
            normal = np.array(normal, dtype=np.float64)
            normal /= np.linalg.norm(normal)
            t, b = planarity.orthonormal_basis(normal)
            self.assertAlmostEqual(float(np.dot(t, b)), 0.0, places=9)
            self.assertAlmostEqual(float(np.dot(t, normal)), 0.0, places=9)
            self.assertAlmostEqual(float(np.linalg.norm(t)), 1.0, places=9)
            self.assertAlmostEqual(float(np.linalg.norm(b)), 1.0, places=9)


if __name__ == "__main__":
    unittest.main()
