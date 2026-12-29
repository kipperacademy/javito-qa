---
name: implementar-com-swarm
description: "Implementa ou conclui uma mudança com pi-subagents, revisão independente, testes automatizados, QA por tema e evidências para usuário final e admin. Use quando o usuário pedir para implementar com swarm ou solicitar essa sequência de validação com subagentes."
compatibility: "Pi com a extensão pi-subagents."
---

# Implementar com swarm

Você coordena a implementação, integra as alterações e decide o que está comprovado. Só você delega. Use **18 sessões distintas** da extensão `pi-subagents`, uma por etapa e tema:

| Etapa | Agente do Pi | Quando iniciar | Permissão |
| --- | --- | --- | --- |
| Revisão | 6 × `reviewer` | Após integrar a implementação | Somente leitura. |
| Testes automatizados | 6 × `worker` | Após a revisão e a confirmação das correções | Executar suítes e editar apenas os testes atribuídos. |
| QA | 6 × `delegate` | Junto com os testes, na mesma versão | Operar o produto e gerar evidências sem editar o código. |

Em cada etapa, cubra geral, performance, segurança, usabilidade e fluidez, UX e regras de negócio. Preserve as verificações padrão do projeto. **Retome os autores após cada correção e as 18 sessões antes da entrega**, mesmo sem achados na primeira rodada.

## Como operar o pi-subagents

1. **Confira os agentes.** No `codemode`, consulte as assinaturas com `text(await api("subagent_agents", "subagent_status", "subagent_resume", "subagent_reply"))` e execute `text(await tools.subagent_agents({}))`. Verifique as ferramentas dos perfis necessários. Sem `codemode`, use as ferramentas de mesmo nome diretamente.
2. **Inicie uma execução por sessão.** Use `subagent` em segundo plano, com `context: "fresh"` e um `label` único por etapa e tema. Faça chamadas independentes em paralelo quando possível. Prefira chamadas individuais a `tasks` para que cada sessão tenha seu próprio ID. Exemplo no `codemode` (preencha os campos `<...>`):

   ```js
   const run = await tools.subagent({
     agent: "reviewer", label: "revisao-seguranca", context: "fresh",
     task: "Revise <versão e caminhos do diff e dos arquivos novos> conforme <pedido e critérios>. Confira autorização e isolamento entre <perfis>. Só leitura, sem delegar. Cite impacto, arquivo:linha e evidência por achado."
   })
   text(run)
   ```

3. **Registre a identidade.** Para cada rótulo, guarde etapa, tema, perfil do Pi, ID inicial (`run.runIds[0]` no exemplo), ID atual, versão, cenários, resultados e evidências. Se não receber um ID, confira o erro antes de repetir a chamada. O nome do agente e o rótulo não identificam uma sessão para retomada.
4. **Acompanhe o lote.** Use `text(await tools.subagent_status({id}))` para conferir uma execução. Quando depender do resultado, chame `subagent_wait({id})` **fora do codemode**. Se houver uma pergunta, responda com `text(await tools.subagent_reply({replyTo: idDaPergunta, message: resposta}))` e continue aguardando. O fim da janela de espera (`window_elapsed`) não encerra a execução. Confira o parecer, não apenas o estado de conclusão.
5. **Retome a sessão, sem criar outro agente.** Para uma execução concluída ou pausada, use `text(await tools.subagent_resume({id: idAtual, message: instrucao}))`. A resposta é texto: registre o **novo ID** como atual e use-o na espera e na próxima retomada. Preserve o histórico de IDs. Não retome a mesma sessão duas vezes em paralelo. Se precisar pausar, use `text(await tools.subagent_stop({ids: [idAtual], interrupt: true}))`; uma parada definitiva impede a retomada.

Com poucas vagas simultâneas, trabalhe em lotes sem fundir responsabilidades. Confira o orçamento acumulado com `text(await tools.subagent_status({}))`. Se o limite da sessão impedir novos disparos, aguarde os agentes ativos terminarem e, em sessão interativa, solicite autorização com `subagent_spawn_budget({additional: quantidade})` diretamente no Pi. Sem delegação disponível, faça as verificações locais possíveis e marque as análises independentes como pendentes.

## 1. Definir o que provar e implementar

- Leia o pedido, a proposta aceita, as instruções do projeto e o estado atual do código. Delimite a mudança e o que deve continuar igual. Se a implementação já existe, retome a partir do que foi entregue.
- Para cada critério, identifique o perfil, a ação, o resultado esperado e como observá-lo. Cubra **usuário final e admin**, além de outros perfis afetados. Se um perfil não participa, explique por quê. Se falta acesso, registre a lacuna.
- Prepare dados sintéticos e sessões separadas por perfil em ambiente autorizado. Para comparar versões, registre as medições de referência e use o Capture ou uma ferramenta local autorizada para documentar o estado visual inicial antes da mudança.
- Implemente a mudança e faça as verificações locais necessárias. Se dividir a implementação, use sessões extras de `worker`, defina quem pode editar cada arquivo, combine as interfaces e integre as partes antes da revisão. Preserve o trabalho de terceiros.

## 2. Revisar e corrigir antes de distribuir a validação

Atribua cada análise abaixo a um revisor independente que não tenha escrito a mudança.

| Revisor | O que examinar na implementação integrada |
| --- | --- |
| Geral | Aderência à proposta, integração entre módulos, regressões, manutenção e lacunas de testes. |
| Performance | Custo do caminho crítico, consultas e requisições repetidas, trabalho desnecessário e crescimento com o volume de dados. |
| Segurança | Autorização no servidor, isolamento entre perfis e contas, validação das entradas e proteção das informações retornadas ou registradas. |
| Usabilidade e fluidez | Sequência das ações, navegação por teclado, foco, feedback, prevenção de erros e recuperação sem perda de dados. |
| Experiência do usuário (UX) | Clareza do objetivo e do próximo passo para cada perfil, hierarquia da informação, consistência dos textos e cobertura dos estados de carregamento, ausência de dados, erro e sucesso. |
| Regras de negócio | Correspondência entre critérios e código, permissões de cada perfil, transições de estado, casos-limite e invariantes que a mudança deve preservar. |

Entregue a cada `reviewer` o pedido, os critérios, as restrições e os caminhos do código e do diff integrado, incluindo arquivos novos e alterações locais pertinentes. Forneça o diff dos commits como texto ou arquivo legível: o revisor não executa comandos Git. Peça uma análise somente leitura, com impacto, localização e reprodução ou evidência de cada achado.

Aguarde os seis pareceres. Confira os achados, corrija os problemas confirmados no escopo e aplique o ciclo de revalidação com os revisores originais. **Só depois dessa etapa dispare os grupos de testes e QA** sobre a mesma versão corrigida. Identifique o commit e as alterações locais, ou o build correspondente.

## 3. Executar testes automatizados e QA

Para cada linha, dispare um subagente de testes automatizados e outro de QA. Preserve os cenários habituais de aceitação e regressão do projeto.

| Tema | Testes automatizados | QA no produto em execução |
| --- | --- | --- |
| Geral | Execute as suítes padrão de integração e regressão do projeto. Confira a cobertura entre módulos. Só classifique uma falha como preexistente com evidência da versão anterior. | Percorra a jornada completa do usuário final e do admin a partir do ponto de entrada habitual. Confira os fluxos relacionados e a persistência do resultado em uma nova sessão. |
| Performance | Meça o custo relevante, como consultas, requisições ou tempo, com volume controlado e repetível. | Meça a resposta da jornada em condições comparáveis. Identifique esperas, travamentos e trabalho duplicado. |
| Segurança | Teste autorização no servidor, isolamento entre contas, validação e proteção de dados. | Com contas de teste de permissões diferentes, confira o acesso permitido, a recusa esperada e a ausência de efeitos indevidos. |
| Usabilidade e fluidez | Automatize interações nos fluxos alterados. Verifique a navegação por teclado, o destino do foco, a preservação dos dados após um erro e a conclusão da tarefa após corrigi-lo. | Percorra a tarefa sem atalhos. Observe o foco e os passos dispensáveis. Verifique se é possível voltar, cancelar, repetir e se recuperar de erros sem perder dados. |
| Experiência do usuário (UX) | Simule carregamento, ausência de dados, erro e sucesso com dados controlados. Verifique automaticamente as mensagens e ações disponíveis em cada estado, como a opção de tentar novamente após uma falha recuperável. | Avalie se o usuário entende o que aconteceu e qual é o próximo passo. Confira textos, hierarquia visual e consistência no celular e no desktop. |
| Regras de negócio | Cubra o caso principal, limites, entradas inválidas, persistência e regressões. | Exercite as regras e exceções de cada perfil. Confira o efeito de uma ação administrativa na experiência do usuário final após recarregar. |

Acrescente um subagente de testes e outro de QA **para cada tema adicional relevante**. Considere acessibilidade ao introduzir controles, concorrência quando duas pessoas puderem editar o mesmo registro e compatibilidade com dados existentes ao alterar o esquema. Defina o risco específico de cada tema para evitar trabalho repetido.

### Como coordenar

- Escreva tarefas autossuficientes. Os agentes não recebem esta conversa, a skill nem todas as ferramentas do coordenador. Informe a versão, o tema, os perfis, o ambiente, os critérios e os limites de escrita. Diga que há outras pessoas trabalhando, que o agente deve preservar suas alterações e que não deve delegar de novo. Peça cenário, comando ou passos, resultado esperado e observado, evidência e limitações.
- Os agentes de testes executam as suítes pertinentes e acrescentam testes de regressão quando necessário, cada um nos arquivos combinados. Os de QA experimentam a versão integrada pela interface, API ou linha de comando, sem editar o produto. Uma leitura de código ou uma suíte aprovada não comprova a jornada.
- Mesmo sem mudança visual, mantenha os seis temas nas três etapas. Em uma API ou CLI, o agente de testes de usabilidade automatiza a sequência de entrada inválida, correção e nova tentativa. O QA de usabilidade verifica se é possível descobrir como se recuperar do erro. O agente de testes de UX confirma se a resposta identifica o campo inválido e informa o formato esperado, conforme o contrato. O revisor e o agente de QA de UX avaliam a clareza e a consistência das mensagens.
- Paralelize tarefas independentes. Isole sessões, dados, portas e artefatos. Reserve recursos compartilhados como a tela para um agente por vez e evite medições sob carga de outras suítes. Se o `delegate` não puder acessar a interface ou capturar evidências, forneça um comando local autorizado ou faça a captura como coordenador. Identifique quem executou cada passo; não atribua ao agente uma jornada que ele não percorreu.
- Para performance, informe ambiente, volume, amostras e referência de comparação. Na ausência de meta ou linha de base, reporte a medição sem inventar um limite de aprovação.

## 4. Corrigir e revalidar cada problema

Aplique este ciclo desde a revisão, inclusive para ajustes pequenos e temas adicionais. Conclua os retestes pontuais antes da rodada final.

1. Consolide achados repetidos sem perder nenhum autor. Reproduza as falhas e corrija as causas dentro do escopo.
2. Retome com `subagent_resume` a sessão de **cada autor** e as demais cujas verificações possam ter sido invalidadas. Agrupe os achados por sessão. Envie a nova versão, as alterações e os passos de reprodução. Peça um veredito por item, com resultado observado e evidência.
3. O revisor reexamina o trecho e suas consequências. O agente de testes repete o caso que falhou e as regressões relacionadas. O de QA repete a jornada com o mesmo perfil e condições e renova as evidências afetadas.
4. Só encerre o achado após a confirmação de todos os autores. Se a falha persistir, corrija e repita. Se não for possível retomar uma sessão, registre a tentativa e o motivo. Peça uma verificação alternativa a um substituto da mesma etapa e tema, se disponível. Mantenha pendente a confirmação original e prossiga com as verificações independentes.

## 5. Repetir a validação completa com os mesmos 18 agentes

Faça esta rodada em toda entrega, inclusive quando a primeira avaliação não revelar falhas. O objetivo é descobrir se as correções prejudicaram comportamentos já aprovados.

1. Identifique uma única versão final pelo commit e pelas alterações locais ou pelo build correspondente. Mantenha o código, os testes e a configuração estáveis durante a rodada.
2. Reative os **18 subagentes originais** com `subagent_resume`, usando o ID atual de cada sessão. Nesta rodada, proíba edições inclusive nos testes. Inclua quem aprovou tudo e quem acabou de fazer um reteste. Envie a cada agente a versão final, as mudanças desde a última avaliação e sua lista completa de verificações. Exija nova execução e evidência para cada ponto.
3. Os **seis revisores** reexaminam a mudança integrada, com atenção aos efeitos das correções em outras partes do produto. Os **seis agentes de testes** repetem suas suítes completas, incluindo os casos antes aprovados e os testes de regressão das falhas corrigidas. O generalista também confere tipos, lint e build conforme o projeto. Os **seis agentes de QA** repetem as jornadas originais do usuário final e do admin nas mesmas condições e renovam as evidências.
4. Aguarde os pareceres e compare o resultado anterior e o atual de cada cenário. Investigue todo caso que passou antes e agora falha. Registre como pendente qualquer verificação sem execução ou evidência. Conte uma aprovação por agente original nesta rodada. Pareceres anteriores, duplicados e de substitutos não completam os 18.
5. Se surgir uma regressão, reproduza o problema, corrija a causa e repita o ciclo de revalidação pontual com os autores. **Após qualquer mudança na versão avaliada, reinicie a rodada completa com os mesmos 18.** Mantenha os resultados anteriores apenas para comparação. Se houver bloqueio técnico, informe o que ficou pendente.

Só declare a rodada aprovada com **18 de 18 confirmações dos agentes originais sobre a mesma versão**, sem falhas ou verificações obrigatórias pendentes. Registre à parte os especialistas adicionais e reative os afetados pelas mudanças.

## 6. Demonstrar e entregar o resultado

Entregue **evidências reais da versão final**. Use o Capture se disponível ou as ferramentas autorizadas do projeto (por exemplo, capturas e vídeos do Playwright). Registre qual ferramenta usou. Para estados visíveis e comparações, use imagens. Para interações, transições ou fluidez que uma imagem não demonstre, prefira gravações curtas e silenciosas.

- Mostre cada perfil afetado com uma legenda que explique o que a imagem comprova. Quando houver relação entre perfis, siga o mesmo registro de teste. Por exemplo, comprove que uma busca não retorna um item, que o admin salva uma nova grafia e que a mesma busca do usuário passa a retornar o item correto. Confira também que o usuário não pode fazer a edição administrativa.
- Compare estados com dados e dimensões equivalentes. Inclua celular e desktop quando a interface for responsiva. Verifique legibilidade e reprodução, oculte dados sensíveis e mantenha os originais fora dos arquivos versionados. Entregue os arquivos revisados com links ou prévias. Agrupe séries longas em uma galeria local quando útil.
- Se não houver interface visual, forneça evidência executável do efeito observável. Se faltar uma ferramenta de captura ou um ambiente necessário, explique o impedimento, identifique eventuais alternativas usadas e marque o que ficou sem comprovação. Se apenas o vídeo falhar, entregue as imagens disponíveis e verifique a interação diretamente. Uma imagem isolada não prova a continuidade do foco ou a duração da espera.

Abra com o que mudou e o que foi possível verificar. Identifique a versão final e informe as confirmações obtidas em revisão, testes e QA, cada grupo de seis, e o total sobre 18. Destaque regressões encontradas e o resultado após a correção. Distingua execução local, CI e prévia publicada.

Mostre as provas para usuário final e admin. Para cada um dos seis temas, informe separadamente o parecer da revisão, os resultados dos testes automatizados e a evidência de QA na versão final. Registre também os resultados sem achados. Se algo não se aplicar, justifique. Se faltou acesso ou execução, marque a verificação como pendente.

Para cada problema, indique quem o relatou, quem verificou a correção e com qual evidência. Distinga confirmação pelo autor, verificação alternativa e pendência. Resuma os temas adicionais, as medições e os bloqueios. Conte cada achado uma vez, mesmo com vários autores ou retestes. Só declare a entrega validada quando os critérios estiverem comprovados e as revalidações obrigatórias concluídas.

Respeite o escopo de publicação do pedido atual. A skill por si só não autoriza abrir PR, fazer merge, publicar evidências externamente, executar migrações remotas ou alterar produção.
