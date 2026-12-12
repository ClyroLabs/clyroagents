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
