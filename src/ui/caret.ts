import React from 'react'
import { Text } from 'ink'
import type { CaretParts } from '../text-cursor.ts'

// The children for a <Text> that shows a block cursor (see caretParts): the character under the
// caret in inverse video, so it keeps its place in the line, or the caret glyph past the end.
export const caretChildren = ({ before, at, after, onText }: CaretParts): React.ReactNode[] => [
  before,
  onText ? React.createElement(Text, { key: 'caret', inverse: true }, at) : at,
  after,
]
