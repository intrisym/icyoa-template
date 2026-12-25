# Appearance and text formatting

## Theme and layout

Use **Theme Availability** in the editor to let players switch themes or set the adventure to light-only or dark-only. The `theme` and `darkTheme` blocks control colours, fonts, and sizes. The player has default dark styling if the adventure has no `darkTheme` block.

Enable **Use the same fonts and sizes in both themes** to make typography follow the light theme in both modes. Edit it under **Shared Typography Settings**. You can still set light and dark colours independently.

Use subcategory advanced fields for section-specific background, text, and accent colours. Subcategories can display as tabs or all together. **Columns per row** controls the layout, and an individual option can override it. Set an option’s value to `1` for a full-width card. Cards wrap as screen space runs out. Test a long description and a narrow viewport before publishing.

## Markdown-style descriptions

Titles, descriptions, and field values that support formatting can use the renderer’s safe Markdown-style syntax. Descriptions support headings, paragraphs, emphasis, lists, links, inline code, and quotes.

```text
# Heading

Use **bold**, *italic*, and `inline code`.

- A bullet
- Another bullet

1. First step
2. Second step

[Project link](https://example.com)
> A short quote
```

Use HTTP, HTTPS, mail links, relative paths, or page anchors. The player escapes raw HTML.

## Inline style tags

| Style | Example |
| --- | --- |
| Colour | `[color=#d32f2f]Red text[/color]` |
| Outline | `[color=black][outline=white]Black[/outline][/color]` |
| Weight | `[weight=600]Semi-bold[/weight]` |
| Size | `[size=28px]Large[/size]` or `[size=+4px]Larger[/size]` |

Use named, hex, RGB, or HSL colours. Weights range from 100 to 900 in increments of 100. Size units are `px`, `em`, `rem`, and `%`. Signed sizes adjust relative to the surrounding text. Unsigned sizes set the size directly.

Close nested tags in reverse order. For example, `[color=red][size=28px]Large red text[/size][/color]`.
