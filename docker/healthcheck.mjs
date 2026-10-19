try {
  const response = await fetch(`http://127.0.0.1:${process.env.PORT || '3000'}/api/health`, { signal: AbortSignal.timeout(3500) });
  const body = await response.json();
  if (!response.ok || body.status !== 'ok' || body.service !== 'cadmium') process.exit(1);
} catch { process.exit(1); }
