"""Pull a mesh out of Blender into the flat numpy layout the metrics expect.

This is the only place bmesh is touched during analysis. Everything downstream
works on plain arrays, which keeps the maths testable outside of Blender.
"""

import bmesh
import numpy as np

UV_WELD_TOLERANCE = 1e-6


class MeshSample:
    """Flat, contiguous arrays describing one object's mesh and UVs."""

    __slots__ = (
        "object_name", "matrix", "loop_pos", "loop_uv", "loop_start",
        "loop_total", "face_index", "island_id", "n_islands", "uv_layer_name",
        "is_editmode", "face_selected",
    )

    def __init__(self, **kwargs):
        for slot in self.__slots__:
            setattr(self, slot, kwargs.get(slot))

    @property
    def n_faces(self):
        return len(self.loop_start)

    def world_positions(self):
        """Corner positions in world space, so areas are measured in scene units."""
        mat = np.array(self.matrix, dtype=np.float64)
        return self.loop_pos @ mat[:3, :3].T + mat[:3, 3]


def _radial_loops(loop):
    """Every other loop sharing this loop's edge, non-manifold fans included."""
    radial = loop.link_loop_radial_next
    while radial is not loop:
        yield radial
        radial = radial.link_loop_radial_next


def _uv_welded(loop_a, loop_b, uv_layer, tolerance):
    """True when two loops of a shared edge hold the same UV coordinates."""
    a0 = loop_a[uv_layer].uv
    a1 = loop_a.link_loop_next[uv_layer].uv
    b0 = loop_b[uv_layer].uv
    b1 = loop_b.link_loop_next[uv_layer].uv
    if loop_a.vert is loop_b.vert:
        # Neighbouring faces wound the same way, so the edge runs in parallel.
        pairs = ((a0, b0), (a1, b1))
    else:
        pairs = ((a0, b1), (a1, b0))
    return all(
        abs(p[0] - q[0]) <= tolerance and abs(p[1] - q[1]) <= tolerance
        for p, q in pairs
    )


def compute_islands(faces, slot_of_face, uv_layer, respect_seams=True,
                    tolerance=UV_WELD_TOLERANCE):
    """Flood fill faces into UV islands. Returns (island_id array, count)."""
    count = len(faces)
    island_id = np.full(count, -1, dtype=np.int64)
    n_islands = 0

    for seed in range(count):
        if island_id[seed] != -1:
            continue
        island_id[seed] = n_islands
        stack = [seed]
        while stack:
            face = faces[stack.pop()]
            for loop in face.loops:
                if respect_seams and loop.edge.seam:
                    continue
                for radial in _radial_loops(loop):
                    slot = slot_of_face[radial.face.index]
                    if slot < 0 or island_id[slot] != -1:
                        continue
                    if _uv_welded(loop, radial, uv_layer, tolerance):
                        island_id[slot] = n_islands
                        stack.append(slot)
        n_islands += 1

    return island_id, n_islands


def _open_bmesh(obj):
    """Return (bmesh, is_editmode, owns_bmesh) for the object's current state."""
    if obj.mode == "EDIT":
        return bmesh.from_edit_mesh(obj.data), True, False
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    return bm, False, True


def sample_object(obj, uv_layer_name="", selected_only=False,
                  respect_seams=True, include_hidden=False):
    """Extract ``obj`` into a :class:`MeshSample`, or None if it has no UVs."""
    if obj is None or obj.type != "MESH":
        return None

    bm, is_editmode, owns = _open_bmesh(obj)
    try:
        uv_layer = None
        if uv_layer_name and uv_layer_name in bm.loops.layers.uv:
            uv_layer = bm.loops.layers.uv[uv_layer_name]
        else:
            uv_layer = bm.loops.layers.uv.active
        if uv_layer is None:
            return None

        bm.faces.ensure_lookup_table()
        bm.faces.index_update()  # stale indices would corrupt the island map
        faces = []
        for face in bm.faces:
            if not include_hidden and face.hide:
                continue
            if selected_only and not face.select:
                continue
            if len(face.verts) < 3:
                continue
            faces.append(face)

        if not faces:
            return None

        # Map bmesh face index -> position in our arrays, -1 when excluded.
        slot_of_face = np.full(len(bm.faces), -1, dtype=np.int64)
        for slot, face in enumerate(faces):
            slot_of_face[face.index] = slot

        loop_total = np.array([len(f.loops) for f in faces], dtype=np.int64)
        loop_start = np.zeros(len(faces), dtype=np.int64)
        np.cumsum(loop_total[:-1], out=loop_start[1:])

        total_loops = int(loop_total.sum())
        loop_pos = np.empty((total_loops, 3), dtype=np.float64)
        loop_uv = np.empty((total_loops, 2), dtype=np.float64)
        cursor = 0
        for face in faces:
            for loop in face.loops:
                loop_pos[cursor] = loop.vert.co
                loop_uv[cursor] = loop[uv_layer].uv
                cursor += 1

        island_id, n_islands = compute_islands(
            faces, slot_of_face, uv_layer, respect_seams=respect_seams
        )

        return MeshSample(
            object_name=obj.name,
            matrix=obj.matrix_world.copy(),
            loop_pos=loop_pos,
            loop_uv=loop_uv,
            loop_start=loop_start,
            loop_total=loop_total,
            face_index=np.array([f.index for f in faces], dtype=np.int64),
            island_id=island_id,
            n_islands=n_islands,
            uv_layer_name=uv_layer.name,
            is_editmode=is_editmode,
            face_selected=np.array([f.select for f in faces], dtype=bool),
        )
    finally:
        if owns:
            bm.free()
