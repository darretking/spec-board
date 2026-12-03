// Test-only shim for happy-dom + DOMPurify >= 3.5.
//
// DOMPurify 3.5 reads node names through the getter on Node.prototype (clobbering hardening).
// In browsers that getter is native and returns the right name for every node type. happy-dom
// instead overrides `nodeName` per subclass and its base Node.prototype getter returns '', so
// DOMPurify sees '' for every element and strips all of them. Re-point the base getter at the
// most-derived subclass getter so it behaves like a browser's. No-op outside DOM environments.
if (typeof Node !== 'undefined') {
  const base = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeName');
  if (base?.get && base.get.call(document.createElement('div')) === '') {
    Object.defineProperty(Node.prototype, 'nodeName', {
      configurable: true,
      enumerable: base.enumerable,
      get(this: Node) {
        for (let p = Object.getPrototypeOf(this); p && p !== Node.prototype; p = Object.getPrototypeOf(p)) {
          const d = Object.getOwnPropertyDescriptor(p, 'nodeName');
          if (d?.get) return d.get.call(this);
        }
        return base.get!.call(this);
      },
    });
  }
}
