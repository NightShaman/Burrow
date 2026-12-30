// Bound the wait, not the underlying I/O. Observe late rejection even after abort.
// The operation owns any additional check at the point of dispatch.
export function waitForDeferred(operation, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const remove = () => signal.removeEventListener('abort', abort);
    const abort = () => { remove(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(operation).then(
      value => { remove(); resolve(value); },
      error => { remove(); reject(error); },
    );
  });
}
