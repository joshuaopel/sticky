"""Minimal stand-ins for Blender's modules.

Enough of bpy, bmesh, gpu and blf exists here to import the add-on, register it,
and run the analysis pipeline against hand-built mesh samples. It is not a
Blender emulator: it catches import errors, bad registration, typos in rarely
hit branches, and shape bugs in the array code.
"""

import sys
import types


class _Prop:
    """Stands in for bpy.props.*Property, recording its default."""

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.default = kwargs.get("default")


def _prop_factory(**kwargs):
    return _Prop(**kwargs)


class _Registrable:
    """Base for PropertyGroup/Operator/Panel stand-ins.

    Annotated properties become plain instance attributes holding their default,
    which is close enough for reading settings in tests.
    """

    def __init__(self):
        for klass in reversed(type(self).__mro__):
            for name, value in getattr(klass, "__annotations__", {}).items():
                if isinstance(value, _Prop):
                    setattr(self, name, value.default)

    @classmethod
    def poll(cls, context):
        return True

    def report(self, level, message):
        pass


class PropertyGroup(_Registrable):
    pass


class Operator(_Registrable):
    pass


class Panel(_Registrable):
    pass


class _Shader:
    """Stand-in for a GPUShader."""

    def __init__(self, name):
        self.name = name
        self.uniforms = {}

    def bind(self):
        pass

    def uniform_float(self, name, value):
        self.uniforms[name] = value


class _Batch:
    """Stand-in for a GPUBatch, recording what was built and drawn."""

    def __init__(self, kind, content):
        self.kind = kind
        self.content = content
        self.draw_calls = []

    def draw(self, shader):
        self.draw_calls.append(shader)


class _View2D:
    @staticmethod
    def view_to_region(x, y, clip=True):
        return x * 100.0, y * 100.0


class _Region:
    view2d = _View2D()


class _Space:
    def __init__(self):
        self.handlers = {}

    def draw_handler_add(self, callback, args, region, event):
        token = object()
        self.handlers[token] = (callback, region, event)
        return token

    def draw_handler_remove(self, token, region):
        if token not in self.handlers:
            raise ValueError("unknown draw handler")
        del self.handlers[token]


class _Scene:
    pass


class _Object:
    pass


def install():
    """Put the stub modules into sys.modules. Idempotent."""
    if "bpy" in sys.modules and getattr(sys.modules["bpy"], "_texel_stub", False):
        return sys.modules["bpy"]

    bpy = types.ModuleType("bpy")
    bpy._texel_stub = True

    bpy_types = types.ModuleType("bpy.types")
    bpy_types.PropertyGroup = PropertyGroup
    bpy_types.Operator = Operator
    bpy_types.Panel = Panel
    bpy_types.Scene = _Scene
    bpy_types.Object = _Object
    bpy_types.SpaceView3D = _Space()
    bpy_types.SpaceImageEditor = _Space()

    bpy_props = types.ModuleType("bpy.props")
    for name in (
        "BoolProperty", "EnumProperty", "FloatProperty", "IntProperty",
        "StringProperty", "PointerProperty", "FloatVectorProperty",
    ):
        setattr(bpy_props, name, _prop_factory)

    registered = []
    bpy_utils = types.ModuleType("bpy.utils")
    bpy_utils.register_class = registered.append
    bpy_utils.unregister_class = lambda cls: registered.remove(cls) if cls in registered else None
    bpy_utils.registered = registered

    handlers = types.ModuleType("bpy.app.handlers")
    handlers.persistent = lambda fn: fn
    handlers.depsgraph_update_post = []
    handlers.load_post = []

    bpy_app = types.ModuleType("bpy.app")
    bpy_app.handlers = handlers
    bpy_app.version = (4, 2, 0)

    bpy.types = bpy_types
    bpy.props = bpy_props
    bpy.utils = bpy_utils
    bpy.app = bpy_app
    bpy.data = types.SimpleNamespace(texts={})
    bpy.context = types.SimpleNamespace(window_manager=types.SimpleNamespace(windows=[]))

    bmesh = types.ModuleType("bmesh")
    bmesh.new = lambda: None
    bmesh.from_edit_mesh = lambda mesh: None
    bmesh.update_edit_mesh = lambda mesh: None

    gpu = types.ModuleType("gpu")
    gpu.shader = types.SimpleNamespace(from_builtin=_Shader)
    gpu.state = types.SimpleNamespace(
        blend_set=lambda mode: None,
        depth_test_set=lambda mode: None,
        face_culling_set=lambda mode: None,
    )
    gpu.types = types.SimpleNamespace(GPUBatch=object)

    gpu_extras = types.ModuleType("gpu_extras")
    gpu_extras_batch = types.ModuleType("gpu_extras.batch")
    gpu_extras_batch.batch_for_shader = lambda shader, kind, content: _Batch(kind, content)
    gpu_extras.batch = gpu_extras_batch

    blf = types.ModuleType("blf")
    blf.size = lambda *args: None
    blf.position = lambda *args: None
    blf.color = lambda *args: None
    blf.draw = lambda *args: None

    for name, module in (
        ("bpy", bpy), ("bpy.types", bpy_types), ("bpy.props", bpy_props),
        ("bpy.utils", bpy_utils), ("bpy.app", bpy_app),
        ("bpy.app.handlers", handlers), ("bmesh", bmesh), ("gpu", gpu),
        ("gpu_extras", gpu_extras), ("gpu_extras.batch", gpu_extras_batch),
        ("blf", blf),
    ):
        sys.modules[name] = module
    return bpy
