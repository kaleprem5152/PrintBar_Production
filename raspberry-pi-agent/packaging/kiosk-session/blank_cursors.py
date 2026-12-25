#!/usr/bin/env python3
"""Write an Xcursor theme whose every pointer is one transparent pixel:  blank_cursors.py THEME_DIR"""
import os
import struct
import sys

# CSS/freedesktop names, then the older X11 names browsers and toolkits fall back to. A missing name would make
# them draw their own built-in arrow.
NAMES = """default context-menu help pointer progress wait cell crosshair text vertical-text alias copy move no-drop
not-allowed grab grabbing all-scroll col-resize row-resize n-resize e-resize s-resize w-resize ne-resize nw-resize
se-resize sw-resize ew-resize ns-resize nesw-resize nwse-resize zoom-in zoom-out dnd-ask all-resize none
left_ptr right_ptr top_left_arrow arrow hand hand1 hand2 pointing_hand openhand closedhand fleur size_all watch
left_ptr_watch half-busy xterm ibeam cross question_arrow whats_this left_ptr_help circle crossed_circle forbidden
dnd-none dnd-copy dnd-move dnd-link link plus sb_h_double_arrow sb_v_double_arrow h_double_arrow v_double_arrow
size_hor size_ver size_bdiag size_fdiag split_h split_v top_side bottom_side left_side right_side top_left_corner
top_right_corner bottom_left_corner bottom_right_corner fd_double_arrow bd_double_arrow X_cursor center_ptr
draft_large draft_small pirate sb_up_arrow sb_down_arrow sb_left_arrow sb_right_arrow""".split()


def blank() -> bytes:
    kind, size, toc_end = 0xFFFD0002, 24, 16 + 12
    head = b"Xcur" + struct.pack("<3I", 16, 0x10000, 1) + struct.pack("<3I", kind, size, toc_end)
    # chunk header, type, size, version, width, height, hot x, hot y, delay, one transparent ARGB pixel
    return head + struct.pack("<9I", 36, kind, size, 1, 1, 1, 0, 0, 0) + struct.pack("<I", 0)


def main(theme: str) -> None:
    cursors = os.path.join(theme, "cursors")
    os.makedirs(cursors, exist_ok=True)
    with open(os.path.join(theme, "index.theme"), "w", encoding="utf-8") as f:
        f.write("[Icon Theme]\nName=PrintBar blank\nComment=Invisible pointer for the kiosk screen\n")
    data = blank()
    for name in NAMES:
        with open(os.path.join(cursors, name), "wb") as f:
            f.write(data)


if __name__ == "__main__":
    main(sys.argv[1])
