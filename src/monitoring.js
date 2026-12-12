// Detecção de anomalias de missão para o dashboard de monitoramento.
// Função pura: recebe a missão (registro ou item de lista) e, opcional,
// todas as missões para comparar custo/duração com a média.
// Retorna [{type, severity, detail}] — sem segredos, só fatos do registro.

function usageOf(m) {
  return (m && (m.usage || (m.report && m.report.usage))) || null;
}

function durationMs(m) {
  const start = Date.parse(m.startedAt || m.createdAt || '');
  const end = Date.parse(m.finishedAt || '');
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
}

export function missionDurationMs(m) {
  return durationMs(m || {});
}

export function detectAnomalies(mission, all = []) {
  const m = mission || {};
  const out = [];
  const add = (type, severity, detail) => out.push({ type, severity, detail });

  if (m.status === 'failed') {
    const interrupted = /interrompid/i.test(String(m.error || ''));
    add(interrupted ? 'interrupted' : 'failed', 'high',
      interrupted ? 'Missão interrompida (reinício do serviço).'
        : `Missão falhou${m.error ? `: ${String(m.error).slice(0, 160)}` : '.'}`);
  }
  if (m.status === 'blocked') {
    add('blocked', 'medium', 'Verificação reprovada / missão bloqueada.');
  }
  if (m.review && m.review.decision === 'rejected') {
    add('rejected', 'medium',
      `Trabalho desaprovado${m.review.reason ? `: ${String(m.review.reason).slice(0, 160)}` : '.'}`);
  }

  const engines = m.llm_engines || (m.report && m.report.llm_engines) || null;
  const switches = (engines && engines.switches) || m.llmSwitches || [];
  if (switches.length) {
    add('engine_switch', 'medium',
      `${switches.length} troca(s) automática(s) de motor (fallback): ` +
      switches.map((s) => `${s.from} → ${s.to} (${s.reason})`).join('; '));
  }

  const usage = usageOf(m);
  const events = (usage && usage.events) || [];
  const count = (type) => events.filter((e) => e.type === type).length;
  if (count('empty_response')) {
    add('empty_response', 'medium',
      `${count('empty_response')} resposta(s) vazia(s) do LLM durante a missão.`);
  }
  if (count('http_429')) {
    add('rate_limit', 'medium',
      `${count('http_429')} resposta(s) HTTP 429 (limite do provedor) durante a missão.`);
  }
  if (count('invalid_json')) {
    add('invalid_json', 'low',
      `${count('invalid_json')} resposta(s) fora do formato JSON de ação.`);
  }
  if (usage && usage.estimatedCalls > 0 && usage.measuredCalls === 0 && usage.calls > 0) {
    add('estimated_usage', 'low',
      'Provedor não retornou usage; tokens são estimativa por caracteres.');
  }

  // Comparações com a média (só com amostra mínima para não gerar ruído).
  const others = (all || []).filter((x) => x && x.id !== m.id);
  const measured = others.map(usageOf).filter((u) => u && u.totalTokens > 0);
  if (usage && usage.totalTokens > 0 && measured.length >= 2) {
    const avg = measured.reduce((s, u) => s + u.totalTokens, 0) / measured.length;
    if (avg > 0 && usage.totalTokens > avg * 1.5) {
      add('high_cost', 'medium',
        `Consumo de ${usage.totalTokens} tokens, acima de 1,5× a média (${Math.round(avg)}).`);
    }
  }
  const durations = others.map(durationMs).filter((d) => d !== null && d > 0);
  const mine = durationMs(m);
  if (mine !== null && mine > 0 && durations.length >= 2) {
    const avg = durations.reduce((s, d) => s + d, 0) / durations.length;
    if (avg > 0 && mine > avg * 2) {
      add('long_duration', 'low',
        `Duração de ${Math.round(mine / 1000)}s, acima de 2× a média (${Math.round(avg / 1000)}s).`);
    }
  }
  return out;
}

export function summarizeMonitoring(missions = []) {
  const list = missions || [];
  const measured = list.map(usageOf).filter((u) => u && u.calls > 0);
  const totalTokens = measured.reduce((s, u) => s + (u.totalTokens || 0), 0);
  return {
    missions: list.length,
    measuredMissions: measured.length,
    totalTokens,
    avgTokensPerMission: measured.length ? Math.round(totalTokens / measured.length) : 0,
    anomalies: list.reduce((s, m) => s + detectAnomalies(m, list).length, 0),
  };
}
