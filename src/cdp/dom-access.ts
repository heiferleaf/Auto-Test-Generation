/** Form fields can shadow a property even when mounted outside the form.
 * Read browser-owned roots once per element, without calling an app accessor. */
export const OPEN_ROOT_READER = `(() => {
  const read = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
  return element => read?.call(element);
})()`;
