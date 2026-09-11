"""Analysis cache, keyed by object name.

Results are kept between redraws so the overlay does not re-run the maths every
frame. Entries are dropped when the mesh changes, when the settings that feed
the analysis change, or when the object goes away.
"""

_ANALYSES = {}
_DIRTY = set()


def get(object_name):
    return _ANALYSES.get(object_name)


def store(object_name, analysis):
    _ANALYSES[object_name] = analysis
    _DIRTY.discard(object_name)


def is_dirty(object_name):
    return object_name in _DIRTY or object_name not in _ANALYSES


def mark_dirty(object_name):
    _DIRTY.add(object_name)


def mark_all_dirty():
    _DIRTY.update(_ANALYSES.keys())


def drop(object_name):
    _ANALYSES.pop(object_name, None)
    _DIRTY.discard(object_name)


def clear():
    _ANALYSES.clear()
    _DIRTY.clear()


def analysed_names():
    return tuple(_ANALYSES.keys())


def prune(valid_names):
    """Drop entries for objects that were renamed or deleted.

    Returns the names that were removed.
    """
    valid = set(valid_names)
    stale = [name for name in _ANALYSES if name not in valid]
    for name in stale:
        drop(name)
    _DIRTY.intersection_update(valid)
    return stale
