/**
 * Leave InferOS for a trusted other origin in this tab, so Back returns to InferOS. Its own module
 * so browser tests can observe the hand-off without leaving the test page.
 */
export const handOff = (href: string): void => {
  window.location.assign(href)
}
