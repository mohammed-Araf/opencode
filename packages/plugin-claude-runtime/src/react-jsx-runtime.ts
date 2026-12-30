// Alias target for `react/jsx-runtime` / `react/jsx-dev-runtime` so function-hook mods compile JSX
// (automatic runtime) without a React install. Produces facade elements via `h`.

import { Fragment, h } from "./facade"

export { Fragment }

export function jsx(type: unknown, props: Readonly<Record<string, unknown>> | null, key?: unknown): unknown {
  const merged: Record<string, unknown> = { ...(props ?? {}) }
  if (key !== undefined) merged.key = key
  return h(type, merged)
}

export const jsxs = jsx
export const jsxDEV = jsx

export default { jsx, jsxs, jsxDEV, Fragment }
