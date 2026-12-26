// Grafo de tarefas + configuração de concorrência (Fase D — 26/12/2026).
//
// Modelo tangível de orquestração em grafo, SEM quebrar o pipeline
// atual: nós com dependências, validação (ids duplicados, dependência
// desconhecida, auto-dependência, ciclo com caminho reportado), ordem
// topológica determinística, nós prontos dado o conjunto concluído e
// "ondas" paralelas (níveis que poderiam rodar ao mesmo tempo).
//
// Concorrência de missões vira configuração com teto seguro, mas o
// padrão continua 1 e a fila serial atual (src/missions.js) NÃO é
// alterada nesta rodada: ligar paralelismo de verdade muda
// comportamento vivo (tokens, disco, repo) e pede decisão/prova
// próprias. A configuração fica registrada e consultável; o executor
// da fila passa a lê-la quando o paralelismo for autorizado.

export const MAX_GRAPH_NODES = 200;
export const MISSION_CONCURRENCY_HARD_CAP = 4;
export const DEFAULT_MISSION_CONCURRENCY = { maxConcurrentMissions: 1 };

function cleanNodes(nodes) {
  if (!Array.isArray(nodes)) throw new Error('Campo nodes deve ser uma lista.');
  if (nodes.length > MAX_GRAPH_NODES) {
    throw new Error(`Grafo grande demais (máx. ${MAX_GRAPH_NODES} nós).`);
  }
  return nodes.map((node, index) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error(`Nó ${index} inválido: esperado objeto {id, dependsOn}.`);
    }
    const id = String(node.id || '').trim();
    if (!id || id.length > 120) throw new Error(`Nó ${index} sem id válido.`);
    const dependsOn = node.dependsOn === undefined ? [] : node.dependsOn;
    if (!Array.isArray(dependsOn)) throw new Error(`Nó ${id}: dependsOn deve ser lista.`);
    return {
      id,
      title: String(node.title || '').slice(0, 200),
      agentTypeId: String(node.agentTypeId || '').slice(0, 120) || null,
      dependsOn: [...new Set(dependsOn.map((d) => String(d).trim()).filter(Boolean))],
    };
  });
}

// Valida e devolve { valid, errors, nodes } sem lançar por grafo ruim
// (só lança por entrada malformada).
export function validateTaskGraph(nodes) {
  const cleaned = cleanNodes(nodes);
  const errors = [];
  const ids = new Set();
  for (const node of cleaned) {
    if (ids.has(node.id)) errors.push(`Id duplicado: ${node.id}.`);
    ids.add(node.id);
  }
  for (const node of cleaned) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) errors.push(`Nó ${node.id} depende de si mesmo.`);
      else if (!ids.has(dep)) errors.push(`Nó ${node.id} depende de "${dep}", que não existe no grafo.`);
    }
  }
  if (!errors.length) {
    const cycle = findCycle(cleaned);
    if (cycle) errors.push(`Ciclo de dependências: ${cycle.join(' → ')}.`);
  }
  return { valid: errors.length === 0, errors, nodes: cleaned };
}

function findCycle(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const state = new Map(); // 0=não visitado 1=na pilha 2=pronto
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id).dependsOn) {
      if (!byId.has(dep)) continue;
      if (state.get(dep) === 1) {
        return [...stack.slice(stack.indexOf(dep)), dep];
      }
      if (!state.get(dep)) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const node of nodes) {
    if (!state.get(node.id)) {
      const found = visit(node.id);
      if (found) return found;
    }
  }
  return null;
}

function assertValid(nodes) {
  const { valid, errors, nodes: cleaned } = validateTaskGraph(nodes);
  if (!valid) {
    const e = new Error(`Grafo inválido: ${errors.join(' ')}`);
    e.status = 400; e.errors = errors;
    throw e;
  }
  return cleaned;
}

// Ordem topológica (dependências antes dos dependentes), desempate
// pela ordem de entrada: determinística para o mesmo grafo.
export function topologicalOrder(nodes) {
  const cleaned = assertValid(nodes);
  const done = new Set();
  const order = [];
  let progressed = true;
  while (order.length < cleaned.length && progressed) {
    progressed = false;
    for (const node of cleaned) {
      if (done.has(node.id)) continue;
      if (node.dependsOn.every((d) => done.has(d))) {
        done.add(node.id);
        order.push(node.id);
        progressed = true;
      }
    }
  }
  return order;
}

// Nós que podem começar agora: dependências todas concluídas e o nó
// ainda não concluído.
export function readyNodes(nodes, completedIds = []) {
  const cleaned = assertValid(nodes);
  const completed = new Set(completedIds || []);
  return cleaned
    .filter((n) => !completed.has(n.id)
      && n.dependsOn.every((d) => completed.has(d)))
    .map((n) => n.id);
}

// Ondas paralelas: onda k = nós cujo caminho mais longo de
// dependências tem comprimento k. Nós da mesma onda não dependem
// entre si (poderiam rodar em paralelo, respeitado o teto).
export function planWaves(nodes) {
  const cleaned = assertValid(nodes);
  const byId = new Map(cleaned.map((n) => [n.id, n]));
  const level = new Map();
  const levelOf = (id) => {
    if (level.has(id)) return level.get(id);
    const deps = byId.get(id).dependsOn;
    const value = deps.length ? 1 + Math.max(...deps.map(levelOf)) : 0;
    level.set(id, value);
    return value;
  };
  const waves = [];
  for (const node of cleaned) {
    const k = levelOf(node.id);
    if (!waves[k]) waves[k] = [];
    waves[k].push(node.id);
  }
  return waves;
}

// ---------- concorrência de missões (configuração) ----------

export function validateConcurrencyConfig(input = {}, current = DEFAULT_MISSION_CONCURRENCY) {
  const out = { ...DEFAULT_MISSION_CONCURRENCY, ...(current || {}) };
  if (input.maxConcurrentMissions !== undefined) {
    const v = Math.floor(Number(input.maxConcurrentMissions));
    if (!Number.isFinite(v) || v < 1 || v > MISSION_CONCURRENCY_HARD_CAP) {
      throw new Error(`Campo maxConcurrentMissions deve ser inteiro entre 1 e ${MISSION_CONCURRENCY_HARD_CAP} (teto seguro).`);
    }
    out.maxConcurrentMissions = v;
  }
  return out;
}

export function ensureConcurrency(org) {
  org.missionConcurrency = validateConcurrencyConfig(org.missionConcurrency || {});
  return org.missionConcurrency;
}

export function setConcurrencyConfig(org, input = {}, actor = null, now = new Date()) {
  const config = validateConcurrencyConfig(input, ensureConcurrency(org));
  config.updatedAt = now.toISOString();
  config.updatedBy = actor?.email || actor?.type || null;
  org.missionConcurrency = config;
  return config;
}

// Vagas livres dado o teto configurado e quantas missões rodam.
// A fila atual é serial (1 por vez) independentemente disto — ver
// cabeçalho do módulo.
export function availableSlots(config, runningCount = 0) {
  const cap = validateConcurrencyConfig(config || {}).maxConcurrentMissions;
  return Math.max(0, cap - Math.max(0, Math.floor(Number(runningCount) || 0)));
}
