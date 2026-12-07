import React from 'react'
import createElement from 'react-syntax-highlighter/dist/esm/create-element'

/**
 * A `renderer` for react-syntax-highlighter that builds exactly the elements of its default
 * renderer (16.x `create-element.js`, inline-style path), only cheaper.
 *
 * The default renderer rebuilds the list of every class name in the theme for each token span
 * and scans it with `Array.includes`; for a 40-line block that is about 1,000 spans times about
 * 80 theme selectors. Here that list is built once per theme object, and the class name and
 * merged style of a span are kept per theme and class list (spans without an own `style`).
 * Keys, props, prop order and style values are the same as the default renderer's;
 * `chatCodeRenderer.test.tsx` compares both on many languages and both themes.
 *
 * Pass it together with `wrapLines={false}`: a custom renderer otherwise turns line wrapping on.
 */

type Stylesheet = { [selector: string]: React.CSSProperties }
type RendererNode = {
  type: 'element' | 'text'
  value?: string | number
  tagName?: React.ElementType
  properties?: { className?: string[]; style?: React.CSSProperties; [key: string]: unknown }
  children?: RendererNode[]
}
type RendererProps = {
  rows: RendererNode[]
  stylesheet: Stylesheet
  useInlineStyles: boolean
}

type StylesheetCache = {
  selectors: Set<string>
  spans: Map<string, { className: string | undefined; style: React.CSSProperties }>
}

const stylesheetCaches = new WeakMap<Stylesheet, StylesheetCache>()

const getStylesheetCache = (stylesheet: Stylesheet): StylesheetCache => {
  let cache = stylesheetCaches.get(stylesheet)
  if (!cache) {
    // The class names of every selector, as RSH collects them (`selector.split('.')`).
    const selectors = new Set<string>()
    for (const selector of Object.keys(stylesheet)) {
      for (const className of selector.split('.')) selectors.add(className)
    }
    cache = { selectors, spans: new Map() }
    stylesheetCaches.set(stylesheet, cache)
  }
  return cache
}

// RSH's `powerSetPermutations`: every ordered combination of up to four class names.
const powerSetPermutations = (arr: string[]): string[] => {
  const length = arr.length
  if (length === 0 || length === 1) return arr
  const items = arr.slice(0, Math.min(length, 4))
  const result: string[] = []
  const permute = (prefix: string[], rest: string[], size: number): void => {
    if (prefix.length === size) {
      result.push(prefix.join('.'))
      return
    }
    for (let i = 0; i < rest.length; i += 1) {
      permute([...prefix, rest[i]], [...rest.slice(0, i), ...rest.slice(i + 1)], size)
    }
  }
  for (let size = 1; size <= items.length; size += 1) {
    if (size === 1) {
      result.push(...items)
      continue
    }
    // Same order as RSH: by size, then by the position of the first, second... item.
    permute([], items, size)
  }
  return result
}

const classNameCombinations = new Map<string, string[]>()
const getClassNameCombinations = (classNames: string[]): string[] => {
  if (classNames.length === 0 || classNames.length === 1) return classNames
  const key = classNames.join('.')
  let combinations = classNameCombinations.get(key)
  if (!combinations) {
    combinations = powerSetPermutations(classNames)
    classNameCombinations.set(key, combinations)
  }
  return combinations
}

// RSH's `createStyleObject`.
const createStyleObject = (
  classNames: string[],
  elementStyle: React.CSSProperties,
  stylesheet: Stylesheet
): React.CSSProperties =>
  getClassNameCombinations(classNames.filter((className) => className !== 'token')).reduce(
    (styleObject, className) => ({ ...styleObject, ...stylesheet[className] }),
    elementStyle
  )

const resolveSpanProps = (
  classNames: string[],
  ownStyle: React.CSSProperties | undefined,
  cache: StylesheetCache,
  stylesheet: Stylesheet
): { className: string | undefined; style: React.CSSProperties } => {
  const compute = () => {
    // For compatibility with older versions of react-syntax-highlighter (RSH's comment).
    const startingClassName = classNames.includes('token') ? ['token'] : []
    const className = startingClassName.concat(
      classNames.filter((name) => !cache.selectors.has(name))
    )
    return {
      className: className.join(' ') || undefined,
      style: createStyleObject(classNames, Object.assign({}, ownStyle), stylesheet)
    }
  }
  // A span with its own style keeps its own merged style object.
  if (ownStyle) return compute()
  const key = classNames.join(' ')
  let span = cache.spans.get(key)
  if (!span) {
    span = compute()
    cache.spans.set(key, span)
  }
  return span
}

const renderNode = (
  node: RendererNode,
  stylesheet: Stylesheet,
  cache: StylesheetCache,
  key: string
): React.ReactNode => {
  const { properties, type, tagName: TagName, value } = node
  if (type === 'text') return value as React.ReactNode
  if (!TagName) return undefined
  const classNames = properties!.className as string[]
  const { className, style } = resolveSpanProps(classNames, properties!.style, cache, stylesheet)
  const props = { ...properties, className, style }
  // RSH creates the children with a fresh counter per element, so their keys all read
  // `code-segment-1-<index>`.
  const children = (node.children as RendererNode[]).map((child, index) =>
    renderNode(child, stylesheet, cache, `code-segment-1-${index}`)
  )
  return React.createElement(TagName, { key, ...props }, children)
}

export const chatPrismRenderer = ({
  rows,
  stylesheet,
  useInlineStyles
}: RendererProps): React.ReactNode => {
  // Class-name output (no inline styles) is left to RSH's own element builder.
  if (!useInlineStyles) {
    return rows.map((node, index) =>
      createElement({
        node: node as Parameters<typeof createElement>[0]['node'],
        stylesheet,
        useInlineStyles,
        key: `code-segment-${index}`
      })
    )
  }
  const cache = getStylesheetCache(stylesheet)
  return rows.map((node, index) => renderNode(node, stylesheet, cache, `code-segment-${index}`))
}
