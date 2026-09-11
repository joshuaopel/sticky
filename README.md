# Texel Tester

A Blender add-on that measures UV stress: texel density, stretch, and how well
each UV island suits a planar projection.

The planarity half is the point of the tool. Blender already tells you *that* an
unwrap is distorted. Texel Tester tells you *why*, by reading face normals and
UV islands together and answering two separate questions per island:

1. **Should this island be planar mapped?** Projecting an island along its
   average normal `N` scales each face's area by `dot(n, N)`, so `1 / dot(n, N)`
   is exactly the stretch a planar projection would inflict on that face. A flat
   island costs 1.0 everywhere. A hemisphere runs to infinity.
2. **Is this island already planar mapped?** A planar projection followed by any
   pan, rotate, scale, or skew is an affine map. So if the island really is
   planar mapped, one 2x3 affine transform takes the projected positions onto
   the stored UVs. Fitting that by least squares leaves a residual, normalized
   by the island's UV diagonal, which is scale free.

Crossing the two answers gives a verdict for every island.

|                    | Already planar mapped | Not planar mapped |
| ------------------ | --------------------- | ----------------- |
| **Flat island**    | Optimal planar        | Planar candidate  |
| **Curved island**  | Planar overreach      | Organic unwrap    |

- **Optimal planar** (green). Flat, and mapped the way it should be. Leave it.
- **Planar candidate** (blue). Flat, but unwrapped some other way. The current
  unwrap is adding distortion for nothing. One click projects it.
- **Planar overreach** (red). A curved surface forced through a planar
  projection. This is the classic texel-stretching mistake and the thing the
  tool exists to find. Split the island at its hard normals, or unwrap it.
- **Organic unwrap** (grey). Curved and unwrapped accordingly. Judge it on
  stretch and density instead.

### The affine residual is not enough on its own

A symmetric roof unfolded perfectly flat is *also* an exact affine image of its
own top-down projection, because both slopes share one scale factor. The
residual is zero either way, so it cannot separate a good unwrap from a stretched
projection.

So every island gets a second reading: does it actually carry the angular
distortion that the projection would have caused? A projected roof shows the
predicted 1.41x anisotropy in its UVs. An unfolded one is conformal. Only an
island that is both an affine image *and* carries the projection's stretch
signature is called an overreach. `tests/test_core.py` pins both roof cases.

## Install

**Prebuilt download:**
[texel_tester-1.0.0.zip](https://github.com/joshuaopel/sticky/raw/refs/heads/claude/texel-tester-blender-plugin-1x7m6n/dist/texel_tester-1.0.0.zip)

Or build it yourself from source with `python3 tools/build_addon.py`.

**Blender 4.2 and newer** (extension): Edit > Preferences > Get Extensions >
Install from Disk, and pick the zip.

**Blender 3.6 to 4.1** (legacy add-on): Edit > Preferences > Add-ons > Install,
pick the zip, then enable "UV: Texel Tester".

Either way, install the zip as downloaded. Do not unzip it first, and do not use
GitHub's "Download ZIP" button on the repository, which wraps the package in an
extra folder that Blender will not accept.

The panels appear in the sidebar (`N`) of both the 3D viewport and the UV
editor, under the **Texel Tester** tab.

## Using it

Set your texture size and target density, press **Analyze**, and read the
overlay. Seven modes:

| Mode | Shows |
| ---- | ----- |
| UV Stress | Worst of density error, stretch, and planar overreach |
| Texel Density | Texels per unit against the target, cold under to hot over |
| Stretch | Angular distortion: how smeared the texture is |
| Planarity | The per-island verdict from the table above |
| Projection Cost | Stretch a planar projection along the island normal would cause |
| Islands | Flat colour per island, for reading the layout |
| Flipped | Faces mirrored in UV space |

Stress is scaled so that 1.0, the top of the ramp, means one octave off: half or
double the target density, twice as smeared in one direction as the other, or a
planar projection costing 2x. That is roughly where a texture visibly breaks
down.

**Don't know your target density?** Turn on Auto Target to use the mesh's own
area-weighted average, or select a face whose density you like and press
**Sample Density**.

### Tools

- **Select Stressed** picks up every face over the stress threshold, in edit mode.
- **Select By Verdict** selects all islands carrying one verdict. Start with
  Planar overreach.
- **Match Target Density** scales each island's UVs about its own centre until it
  hits the target, leaving the layout arrangement alone.
- **Planar Project Island** re-projects islands along their own average normal,
  at the target density, and puts them back where they sat in the UV space. By
  default it only touches islands the analysis called planar candidates, so it
  will not flatten something that needs a real unwrap.
- **Write Report** dumps a full breakdown, worst islands first, to a text block.

### Settings that matter

- **Flat Threshold** (default 1.05) is the worst projection cost an island may
  have and still count as flat. 1.05 is about an 18 degree normal cone. Raise it
  for hard-surface work where gentle curvature is fine to project.
- **Fit Tolerance** (default 0.02) is how far the UVs may drift from a perfect
  planar projection, as a fraction of the island's UV diagonal.
- **Stretch Signature** (default 0.5) is the fraction of a projection's predicted
  distortion that must show up in the UVs before a curved island is called an
  overreach.
- **Respect Seams** treats marked seams as island boundaries even when the UVs
  are still welded, which matters if you mark seams before unwrapping.

Analysis runs on the base mesh, with modifiers off, so the numbers describe the
UVs you authored rather than a subdivided result.

## Layout

```
texel_tester/
  core/metrics.py     areas, normals, texel density, per-triangle distortion
  core/planarity.py   island normals, affine fit, the verdict matrix
  core/extract.py     the only bmesh code, mesh to flat numpy arrays
  core/analysis.py    orchestration, stress blending, summaries
  core/cache.py       per-object results, invalidated by the depsgraph
  draw/colors.py      colour ramps
  draw/overlay.py     GPU batches and the viewport and UV editor handlers
  operators.py        analyze, select, rescale, project, report
  ui.py               sidebar panels, generated for both editors
```

Everything under `core/` except `extract.py` is free of `bpy`, so the maths runs
and is tested outside Blender.

## Tests

The maths and the registration flow run without Blender:

```
pip install numpy
python3 -m unittest discover -s tests -v
```

That covers areas and normals on n-gons, texel density including non-square
textures and scene unit scale, the singular-value distortion metric, all four
planarity verdicts, the colour ramps, batch building, and add-on registration.
Blender's own modules are stubbed in `tests/blender_stubs.py`.

For the real thing, against actual bmesh data and the operators:

```
blender --background --factory-startup --python tests/blender_smoke.py
```

It exits non-zero on the first failure. Steps that background Blender cannot run,
such as GPU batch building, report as skipped rather than failed.

## License

GPL-3.0-or-later, as required for Blender add-ons. Full text:
https://www.gnu.org/licenses/gpl-3.0.html
