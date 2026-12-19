// Segmentação de agentes por natureza da missão (anti-desperdício de tokens).
// Cada modo muda de verdade quem executa no serviço: menos agentes, menos
// passos e menos contexto = menos tokens. As estimativas são relativas ao
// time completo (100%) e servem como referência de consumo, não medição.

export const TEAM_MODES = {
  full: {
    id: 'full',
    label: 'Time completo',
    agents: ['Arquiteto', 'Engenheiro de Dados', 'Engenheiro de Plataforma', 'Engenheiro Frontend', 'Revisor/QA'],
    estimatePct: 100,
    modifiesCode: true,
    description: 'Missões grandes ou que cruzam frontend, backend e dados.',
  },
  planning: {
    id: 'planning',
    label: 'Só planejamento',
    agents: ['Arquiteto'],
    estimatePct: 15,
    modifiesCode: false,
    description: 'Plano detalhado e estimativa, sem alterar código.',
  },
  frontend: {
    id: 'frontend',
    label: 'Frontend',
    agents: ['Arquiteto (enxuto)', 'Engenheiro Frontend', 'Revisor/QA'],
    estimatePct: 45,
    modifiesCode: true,
    description: 'Interface, layout, componentes e experiência do usuário.',
  },
  backend: {
    id: 'backend',
    label: 'Backend & dados',
    agents: ['Arquiteto (enxuto)', 'Engenheiro Backend & Dados', 'Revisor/QA'],
    estimatePct: 45,
    modifiesCode: true,
    description: 'APIs, banco de dados, integrações e regras de negócio.',
  },
  review: {
    id: 'review',
    label: 'Revisão/QA',
    agents: ['Revisor/QA'],
    estimatePct: 25,
    modifiesCode: false,
    description: 'Auditoria do repositório/branch, sem implementar.',
  },
  'quick-fix': {
    id: 'quick-fix',
    label: 'Correção rápida',
    agents: ['Engenheiro generalista', 'Verificação leve'],
    estimatePct: 30,
    modifiesCode: true,
    description: 'Bug ou ajuste pequeno e bem delimitado.',
  },
  docs: {
    id: 'docs',
    label: 'Documentação',
    agents: ['Engenheiro de documentação', 'Revisão leve'],
    estimatePct: 30,
    modifiesCode: true,
    description: 'README, guias, comentários e textos técnicos.',
  },
  // Agente único escolhido no dashboard/API (agent_type_id): quem atua,
  // com quais instruções, ferramentas e permissões, é o tipo de agente.
  // Sem agent_type_id a criação é recusada no servidor.
  agent: {
    id: 'agent',
    label: 'Agente único',
    agents: ['Agente único'],
    estimatePct: 30,
    modifiesCode: true,
    description: 'Um tipo de agente do dashboard executa a missão sozinho, nas permissões dele.',
  },
};

export const DEFAULT_TEAM_MODE = 'full';

export function resolveTeamMode(input) {
  if (input === undefined || input === null || input === '') return DEFAULT_TEAM_MODE;
  const id = String(input).trim().toLowerCase();
  if (!Object.hasOwn(TEAM_MODES, id)) {
    throw new Error(`Campo team_mode inválido: use ${Object.keys(TEAM_MODES).join(', ')}.`);
  }
  return id;
}

export function teamModeInfo(input) {
  return TEAM_MODES[resolveTeamMode(input)];
}

// Sugestão automática por palavras-chave (heurística local, zero tokens).
// A ordem importa: intenções explícitas (planejar/revisar/documentar)
// vencem o domínio (frontend/backend), que vence correção rápida.
const SUGGESTION_RULES = [
  ['planning', /\b(planej\w*|plano|arquitetura|proposta|estimativa|roadmap|desenhar a solu|como (fazer|implementar|estruturar))\b/i],
  ['review', /\b(revis\w*|auditor\w*|qa|qualidade|code review|analis\w+ o (código|codigo|repositório|repositorio)|verific\w+ se)\b/i],
  ['docs', /\b(documenta\w*|readme|guia|manual|wiki|comentários no código|comentarios no codigo)\b/i],
  ['frontend', /\b(frontend|front-end|interface|layout|tela|página|pagina|componente|css|html|ui|ux|botão|botao|modal|responsiv\w*|visual)\b/i],
  ['backend', /\b(backend|back-end|api|banco de dados|database|sql|supabase|endpoint|servidor|integração|integracao|webhook|autenticação|autenticacao)\b/i],
  ['quick-fix', /\b(corrig\w*|bug|erro|falha|ajuste|consert\w*|hotfix|pequena? (correção|mudança|alteração))\b/i],
];

export function suggestTeamMode(missionText) {
  const text = String(missionText || '');
  if (!text.trim()) return DEFAULT_TEAM_MODE;
  for (const [mode, pattern] of SUGGESTION_RULES) {
    if (pattern.test(text)) return mode;
  }
  return DEFAULT_TEAM_MODE;
}

// Níveis de dedicação/esforço (dosagem proporcional de força):
// combinam com o team_mode — quem executa × com que profundidade.
// Multiplicador sobre a estimativa do modo (medium = referência atual).
export const EFFORT_LEVELS = {
  prototype: {
    id: 'prototype',
    label: 'Prototipal',
    multiplier: 0.45,
    stepsFactor: 0.55,
    tokensFactor: 0.6,
    contextFactor: 0.5,
    repoLinesFactor: 0.5,
    repairRounds: 0,
    description: 'Rascunho funcional rápido: solução mínima viável, sem refatorações amplas nem rodada de reparo.',
    prompt: 'NÍVEL DE DEDICAÇÃO: PROTOTIPAL. Entregue a solução mínima viável e funcional, pelo caminho mais curto e seguro. Sem refatorações amplas, sem polimento extra, sem testes extensos — só o essencial para validar a ideia. Seja direto e econômico: leia apenas o indispensável.',
  },
  medium: {
    id: 'medium',
    label: 'Médio',
    multiplier: 1,
    stepsFactor: 1,
    tokensFactor: 1,
    contextFactor: 1,
    repoLinesFactor: 1,
    repairRounds: 1,
    description: 'Equilíbrio padrão: implementação completa do escopo, verificação e uma rodada de reparo se preciso.',
    prompt: 'NÍVEL DE DEDICAÇÃO: MÉDIO. Implemente o escopo completo com qualidade equilibrada: código consistente com o projeto, verificação do essencial e documentação breve do que foi feito.',
  },
  full: {
    id: 'full',
    label: 'Completo',
    multiplier: 1.75,
    stepsFactor: 1.5,
    tokensFactor: 1.5,
    contextFactor: 1.6,
    repoLinesFactor: 1.5,
    repairRounds: 2,
    description: 'Máxima dedicação: testes, casos de borda, documentação e até duas rodadas de reparo com verificação profunda.',
    prompt: 'NÍVEL DE DEDICAÇÃO: COMPLETO. Dedicação máxima: cubra casos de borda e erros, escreva/atualize testes quando houver suíte, documente decisões e deixe o trabalho pronto para produção. Verifique com profundidade antes de encerrar.',
  },
};

export const DEFAULT_EFFORT_LEVEL = 'medium';

export function resolveEffortLevel(input) {
  if (input === undefined || input === null || input === '') return DEFAULT_EFFORT_LEVEL;
  const id = String(input).trim().toLowerCase();
  if (!Object.hasOwn(EFFORT_LEVELS, id)) {
    throw new Error(`Campo effort_level inválido: use ${Object.keys(EFFORT_LEVELS).join(', ')}.`);
  }
  return id;
}

export function effortLevelInfo(input) {
  return EFFORT_LEVELS[resolveEffortLevel(input)];
}

// Estimativa combinada: team_mode × dedicação, relativa ao time
// completo em nível médio (= 100%). Ex.: planning+prototype ≈ 7%;
// full+full ≈ 175% (dedicação máxima custa mais que o padrão).
export function combinedEstimatePct(teamMode, effortLevel) {
  const pct = teamModeInfo(teamMode).estimatePct * effortLevelInfo(effortLevel).multiplier;
  return Math.max(1, Math.round(pct));
}
