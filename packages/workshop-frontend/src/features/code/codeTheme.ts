/**
 * Shared CodeMirror theme + monospace font stack used by the code view's editors (CodeEditor
 * and CodeDiffEditor). Ported from the Workshop's former Monaco theme -- the palette is the
 * same one gatekeeper-context's Monaco-matched CodeMirror theme uses, so gadget code looks
 * identical across surfaces. The diff layer's own styling lives in CodeDiffEditor.css.
 */

import { EditorView } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'
import type { Extension } from '@codemirror/state'
import type { ResolvedThemeMode } from '../../theme'

export const monoFont =
  'var(--font-mono)'

const highlight = HighlightStyle.define([
  { tag: t.comment, color: 'var(--text-color-kumo-subtle)', fontStyle: 'italic' },
  {
    tag: [
      t.keyword, t.moduleKeyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword,
      t.modifier, t.self,
    ],
    color: 'var(--color-media-100)',
  },
  { tag: t.operator, color: 'var(--text-color-kumo-subtle)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape], color: 'var(--text-color-kumo-success)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--text-color-kumo-warning)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--text-color-kumo-warning)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: 'var(--text-color-kumo-link)' },
  { tag: [t.variableName, t.propertyName], color: 'var(--text-color-kumo-default)' },
  { tag: t.constant(t.variableName), color: 'var(--text-color-kumo-warning)' },
  { tag: t.standard(t.variableName), color: 'var(--text-color-kumo-link)' },
  { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace], color: 'var(--text-color-kumo-subtle)' },
  { tag: t.tagName, color: 'var(--text-color-kumo-danger)' },
  { tag: t.attributeName, color: 'var(--text-color-kumo-warning)' },
  { tag: t.attributeValue, color: 'var(--text-color-kumo-success)' },
  { tag: t.heading, color: 'var(--color-media-100)' },
  { tag: t.url, color: 'var(--text-color-kumo-success)' },
])

// Shared structural rules (fonts, sizing, gutters), parameterized by palette.
function editorChrome(colors: {
  bg: string; fg: string; gutter: string; gutterActive: string; selection: string
  inactiveSelection: string; matchHighlight: string; panelBg: string; line: string
}, dark: boolean): Extension {
  return EditorView.theme(
    {
      '&': {
        color: colors.fg,
        backgroundColor: colors.bg,
        height: '100%',
        fontSize: '13px',
      },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': {
        fontFamily: monoFont,
        lineHeight: '20px',
        overflow: 'auto',
      },
      '.cm-content': { padding: '12px 0', caretColor: colors.fg },
      '.cm-line': { padding: '0 16px 0 12px' },
      '.cm-gutters': {
        backgroundColor: colors.bg,
        border: 'none',
        color: colors.gutter,
        fontSize: '12px',
      },
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 14px', minWidth: '36px' },
      '.cm-activeLine': { backgroundColor: 'transparent' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: colors.gutterActive },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: colors.fg },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection':
        { backgroundColor: colors.selection },
      '.cm-selectionBackground': { backgroundColor: colors.inactiveSelection },
      '.cm-selectionMatch': { backgroundColor: colors.matchHighlight },
      '.cm-searchMatch': { backgroundColor: colors.matchHighlight },
      '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: colors.selection },
      '.cm-panels': { backgroundColor: colors.panelBg, color: colors.fg },
      '.cm-panels.cm-panels-bottom': { borderTop: `1px solid ${colors.line}` },
      '.cm-panel.cm-search [name=close]': { color: colors.fg },
      '.cm-foldGutter .cm-gutterElement': { cursor: 'pointer' },
      '.cm-foldPlaceholder': {
        backgroundColor: 'transparent',
        border: 'none',
        color: colors.gutterActive,
      },
    },
    { dark },
  )
}

const chrome = {
  bg: 'var(--color-kumo-elevated)',
  fg: 'var(--text-color-kumo-default)',
  gutter: 'var(--text-color-kumo-subtle)',
  gutterActive: 'var(--text-color-kumo-subtle)',
  selection: 'var(--color-kumo-info-tint)',
  inactiveSelection: 'var(--color-kumo-tint)',
  matchHighlight: 'var(--color-kumo-info-tint)',
  panelBg: 'var(--color-kumo-overlay)',
  line: 'var(--color-kumo-line)',
}

const chromeLight = editorChrome(chrome, false)
const chromeDark = editorChrome(chrome, true)

/** The editor theme (chrome + syntax highlighting) for the given resolved UI theme mode. */
export function codeEditorTheme(mode: ResolvedThemeMode): Extension {
  return [mode === 'dark' ? chromeDark : chromeLight, syntaxHighlighting(highlight)]
}
