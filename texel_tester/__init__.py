"""Texel Tester - a UV stress tool for Blender.

Reads texel density, UV stretch, and per-island planar-mapping quality, then
shades the result over the mesh and in the UV editor.
"""

bl_info = {
    "name": "Texel Tester",
    "author": "Texel Tester contributors",
    "version": (1, 0, 0),
    "blender": (3, 6, 0),
    "location": "3D Viewport and UV Editor > Sidebar > Texel Tester",
    "description": "UV stress analysis: texel density, stretch, and planar-mapping quality per island",
    "category": "UV",
    "doc_url": "https://github.com/joshuaopel/sticky",
}

import bpy
from bpy.app.handlers import persistent

from . import operators, props, ui
from .core import cache
from .draw import overlay


@persistent
def _on_depsgraph_update(scene, depsgraph):
    """Invalidate cached analyses for anything that moved or was edited."""
    cached = cache.analysed_names()
    if cached and len(cached) > len(bpy.data.objects):
        # Cheap signal that something was renamed or deleted.
        for name in cache.prune(obj.name for obj in bpy.data.objects):
            overlay.invalidate_batches(name)

    for update in depsgraph.updates:
        datablock = update.id
        if not isinstance(datablock, bpy.types.Object) or datablock.type != "MESH":
            continue
        if not (update.is_updated_geometry or update.is_updated_transform):
            continue
        name = getattr(datablock.original, "name", datablock.name)
        cache.mark_dirty(name)
        overlay.invalidate_batches(name)


@persistent
def _on_file_load(*_args):
    cache.clear()
    overlay.invalidate_batches()


modules = (props, operators, ui)


def register():
    for module in modules:
        module.register()
    overlay.register()

    if _on_depsgraph_update not in bpy.app.handlers.depsgraph_update_post:
        bpy.app.handlers.depsgraph_update_post.append(_on_depsgraph_update)
    if _on_file_load not in bpy.app.handlers.load_post:
        bpy.app.handlers.load_post.append(_on_file_load)


def unregister():
    if _on_depsgraph_update in bpy.app.handlers.depsgraph_update_post:
        bpy.app.handlers.depsgraph_update_post.remove(_on_depsgraph_update)
    if _on_file_load in bpy.app.handlers.load_post:
        bpy.app.handlers.load_post.remove(_on_file_load)

    overlay.unregister()
    for module in reversed(modules):
        module.unregister()
    cache.clear()


if __name__ == "__main__":
    register()
