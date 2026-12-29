// Never let a unit test use Node's process-wide Web Storage file, even if
// NODE_OPTIONS enables it. Tests that exercise storage supply their own fakes.
if (typeof window === "undefined") {
  for (const name of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(globalThis, name, {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }
}
