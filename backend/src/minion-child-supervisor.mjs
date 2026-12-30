const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// A cancellation may arrive while the runner is still opening its child.
// Resolve the handle at signal time, including during delayed escalation.
export function superviseMinionChild(signal, getChild) {
  let killTimer;
  const kill = sig => {
    const child = getChild();
    if (!child) return;
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch { /* Process may already be gone. */ }
  };
  const abort = () => {
    kill('SIGTERM');
    killTimer ||= setTimeout(() => kill('SIGKILL'), 500);
    killTimer.unref();
  };
  signal.addEventListener('abort', abort, { once: true });

  // Yield only the actual races. An async wrapper adds a microtask before the
  // runner checks cancellation, changing whether a completed answer is saved.
  function* wait(client, fail) {
    while (!client.closed) {
      if (client.failure) { abort(); fail(client.failure); }
      if (signal.aborted) { abort(); signal.throwIfAborted(); }
      yield Promise.race([client.exit, delay(25)]);
    }
  }

  let cleanupUnconfirmed = false;
  function* shutdown(client) {
    const child = getChild();
    signal.removeEventListener('abort', abort);
    if (child) {
      // Kill the local process group even when its leader exited; descendants
      // must not outlive the runner. Remote adapter forwards group kill to host.
      kill('SIGTERM');
      if (!client?.closed) yield Promise.race([client?.exit || delay(750), delay(750)]);
      kill('SIGKILL');
      if (!client?.closed) yield Promise.race([client?.exit || delay(750), delay(750)]);
      cleanupUnconfirmed = !client?.closed;
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    }
    clearTimeout(killTimer);
  }
  return { abort, wait, shutdown, get cleanupUnconfirmed() { return cleanupUnconfirmed; } };
}
