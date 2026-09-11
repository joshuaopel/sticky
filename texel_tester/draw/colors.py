"""Colour ramps for the overlay. Numpy only, no Blender imports."""

import numpy as np

from ..core import planarity

# Diverging ramp for density: cold means starved of texels, hot means wasteful,
# green is on target. Stops are (position, r, g, b).
DENSITY_RAMP = (
    (0.00, 0.10, 0.25, 0.85),
    (0.35, 0.15, 0.65, 0.90),
    (0.50, 0.15, 0.80, 0.35),
    (0.65, 0.95, 0.80, 0.15),
    (1.00, 0.90, 0.15, 0.10),
)

# Sequential ramp for anything where zero is good and one is bad.
STRESS_RAMP = (
    (0.00, 0.15, 0.75, 0.35),
    (0.35, 0.85, 0.85, 0.20),
    (0.70, 0.95, 0.50, 0.10),
    (1.00, 0.90, 0.10, 0.10),
)

# Perceptually even alternative for users who need one.
VIRIDIS_RAMP = (
    (0.00, 0.267, 0.005, 0.329),
    (0.25, 0.229, 0.322, 0.545),
    (0.50, 0.128, 0.567, 0.551),
    (0.75, 0.370, 0.789, 0.383),
    (1.00, 0.993, 0.906, 0.144),
)

VERDICT_COLORS = {
    planarity.OPTIMAL: (0.15, 0.75, 0.35),
    planarity.CANDIDATE: (0.20, 0.60, 0.95),
    planarity.OVERREACH: (0.92, 0.16, 0.16),
    planarity.ORGANIC: (0.55, 0.55, 0.58),
}

FLIPPED_COLOR = (1.00, 0.10, 0.60)
NEUTRAL_COLOR = (0.35, 0.35, 0.38)

RAMPS = {
    "DENSITY": DENSITY_RAMP,
    "STRESS": STRESS_RAMP,
    "VIRIDIS": VIRIDIS_RAMP,
}


def apply_ramp(values, ramp):
    """Map values in 0-1 through a ramp. Returns an (N, 3) float array."""
    values = np.clip(np.asarray(values, dtype=np.float64), 0.0, 1.0)
    positions = np.array([stop[0] for stop in ramp])
    out = np.empty((len(values), 3))
    for channel in range(3):
        out[:, channel] = np.interp(
            values, positions, [stop[channel + 1] for stop in ramp]
        )
    return out


def density_to_unit(density, target, octaves=1.0):
    """Position a density on the diverging ramp, 0.5 meaning exactly on target.

    ``octaves`` is how many doublings away from target reach the ends of the
    ramp, so the scale stays readable whatever the target happens to be.
    """
    target = max(float(target), 1e-9)
    octaves = max(float(octaves), 1e-6)
    offset = np.log2(np.maximum(density, 1e-9) / target) / octaves
    return np.clip(0.5 + 0.5 * offset, 0.0, 1.0)


def islands_to_hues(island_id, n_islands, seed=0):
    """Stable pseudo-random colour per island, for reading the layout."""
    if n_islands <= 0:
        return np.zeros((len(island_id), 3))
    ids = np.asarray(island_id, dtype=np.int64)
    # A golden-ratio walk keeps neighbouring island ids far apart in hue.
    hue = np.mod((ids + seed) * 0.6180339887498949, 1.0)
    return _hsv_to_rgb(hue, np.full(len(ids), 0.65), np.full(len(ids), 0.95))


def _hsv_to_rgb(h, s, v):
    i = np.floor(h * 6.0).astype(np.int64)
    f = h * 6.0 - i
    p = v * (1.0 - s)
    q = v * (1.0 - f * s)
    t = v * (1.0 - (1.0 - f) * s)
    i = np.mod(i, 6)
    choices = np.array([
        [v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q],
    ])
    out = np.empty((len(h), 3))
    for channel in range(3):
        out[:, channel] = np.choose(i, choices[:, channel])
    return out
