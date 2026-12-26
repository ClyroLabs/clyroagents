// Onboarding guiado — checklist por workspace (Fase A — 26/12/2026).
//
// Estado derivado só do que já existe no servidor (configurações do
// workspace, personas, conectores, missões): nenhum dado inventado e
// nenhuma marcação manual guardada. Se a fonte não prova o passo, o
// passo aparece como pendente com o motivo honesto — ex.: chave LLM
// do cliente vive no painel/cofre e o servidor só enxerga o
// provedor/modelo padrão configurado no workspace.

export function buildOnboardingChecklist({
  settings = {}, agentTypes = [], connectors = [], triggers = [],
  missions = [], apiKeys = [],
} = {}) {
  const customAgents = agentTypes.filter((a) => a && !a.builtin);
  const enabledConnectors = connectors.filter((c) => c && c.enabled);
  const repos = new Set(missions.map((m) => m?.repo_url).filter(Boolean));
  const llmConfigured = Boolean(settings.llmProvider || settings.llmModel);

  const steps = [
    {
      id: 'llm_key',
      title: 'Configurar provedor/modelo de LLM do workspace',
      done: llmConfigured,
      detail: llmConfigured
        ? `Padrão do workspace: ${settings.llmProvider || 'provedor da plataforma'}${settings.llmModel ? ` / ${settings.llmModel}` : ''}.`
        : 'Nenhum provedor/modelo padrão salvo nas configurações do workspace (a chave em si vive no painel/cofre, nunca aqui).',
      actionHint: 'PUT /settings com llmProvider/llmModel, ou cadastre a chave no painel.',
    },
    {
      id: 'repo',
      title: 'Conectar um repositório (primeira missão com repo)',
      done: repos.size > 0,
      detail: repos.size
        ? `${repos.size} repositório(s) já usados em missões deste workspace.`
        : 'Nenhuma missão com repositório ainda neste workspace.',
      actionHint: 'Crie uma missão informando repo_url.',
    },
    {
      id: 'persona',
      title: 'Criar uma persona própria de agente',
      done: customAgents.length > 0,
      detail: customAgents.length
        ? `${customAgents.length} persona(s) própria(s): ${customAgents.map((a) => a.name).slice(0, 5).join(', ')}.`
        : 'Só existem os agentes padrão do time; nenhuma persona própria criada.',
      actionHint: 'POST /agents (agents:manage) ou use o copiloto de personas.',
    },
    {
      id: 'connector',
      title: 'Configurar um conector de negócio',
      done: connectors.length > 0,
      detail: connectors.length
        ? `${connectors.length} conector(es) configurado(s), ${enabledConnectors.length} ligado(s), ${triggers.length} gatilho(s). Envio continua exigindo aprovação e canal provado.`
        : 'Nenhum conector de negócio configurado (templates criam conector+gatilho desligados).',
      actionHint: 'GET /business/templates e POST /business/templates/:id/instantiate (business:manage).',
    },
    {
      id: 'example_mission',
      title: 'Rodar a missão de exemplo',
      done: missions.length > 0,
      detail: missions.length
        ? `${missions.length} missão(ões) já criadas neste workspace.`
        : 'Nenhuma missão criada ainda; a primeira serve de exemplo guiado.',
      actionHint: 'POST /missions com uma tarefa pequena e revisável.',
    },
    {
      id: 'api_key',
      title: 'Gerar chave de integração (opcional)',
      done: apiKeys.some((k) => k && !k.revokedAt),
      optional: true,
      detail: apiKeys.some((k) => k && !k.revokedAt)
        ? 'Há chave de integração ativa (strata_live_…) neste workspace.'
        : 'Nenhuma chave de integração ativa; só é necessária para integrar sistemas externos.',
      actionHint: 'POST /api-keys (api_keys:manage) com escopos mínimos.',
    },
  ];

  const required = steps.filter((s) => !s.optional);
  const doneRequired = required.filter((s) => s.done).length;
  return {
    steps,
    progress: {
      done: doneRequired,
      total: required.length,
      percent: required.length ? Math.round((doneRequired / required.length) * 100) : 100,
    },
    complete: doneRequired === required.length,
    nextStep: required.find((s) => !s.done)?.id || null,
  };
}
