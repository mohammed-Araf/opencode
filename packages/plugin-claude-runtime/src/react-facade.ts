// Alias target for `react` (classic `React.createElement` JSX factory) used by function-hook mods
// that compile JSX without importing React themselves.

import { Fragment, h } from "./facade"

export { Fragment }

export function createElement(
  type: unknown,
  props: Readonly<Record<string, unknown>> | null,
  ...children: unknown[]
): unknown {
  return h(type, props, ...children)
}

export default { createElement, Fragment }
