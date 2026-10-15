# Icon-only chat and action controls

Approved scope: remove both input placeholders and replace Send, Copy,
Regenerate, Settings, Action answer and Save to Obsidian labels with monochrome
inline SVG icons. Use a paper plane, overlapping sheets, circular arrow, gear,
text speech bubble and bookmark respectively. No icon dependency or IPC change.
Keep existing new-session and source/context labels. Settings remains separate.

Use consistent 18px icons and 34px button hit areas. Preserve disabled states,
Chinese accessible names, hover titles and visible keyboard focus. SVGs are
decorative. Retain Enter to send and Shift+Enter for a newline; expose the hint
through the input's accessible description and title, not a placeholder.
The action-return control remains hidden until the first action initializes.

Extend the existing WebView2 checks for accessible button labels, blank inputs,
icon clicks and keyboard sending. Inspect default, streaming, completed and
narrow chat/action screenshots. Build alpha.5 and test its portable EXE without
reading or modifying live app data. Commit locally; do not publish this preview.
