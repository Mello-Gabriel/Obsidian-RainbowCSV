# RainbowCSV for Obsidian

Plugin **RainbowCSV** para o Obsidian, inspirado no projeto MIT [`mechatroner/vscode_rainbow_csv`](https://github.com/mechatroner/vscode_rainbow_csv).

100% local, zero build, sem dependências externas, sem telemetria e compatível com desktop e mobile (`isDesktopOnly: false`).

## Funcionalidades

- **Realce Rainbow em 10 cores** (temas Claro e Escuro) para arquivos `.csv` e `.tsv`, respeitando campos entre aspas (`"a,b"`).
- **Detecção automática e troca rápida de separador**: `,`, `;`, `Tab (\t)`, `|` e separador personalizado nas configurações.
- **Números de linha**: coluna fixa de numeração no modo Código e coluna `#` fixa no modo Tabela.
- **Rolagem horizontal sem quebra de linha**: evita quebrar linhas ao diminuir a largura da janela (com opção configurável de *Word Wrap* nas configurações).
- **Seleção e ações por coluna (botão direito, estilo VS Code)**: clique com o botão direito em qualquer coluna (modo Código, Sticky Header ou modo Tabela) para selecionar a coluna inteira, adicionar múltiplas colunas à seleção, copiar (dados, com cabeçalho, CSV ou Markdown), consultar no Query ou excluir a coluna.
- **Edições rápidas no texto selecionado (botão direito)**: ao selecionar qualquer texto ou coluna (inclusive com múltiplos cursores), transforme em **MAIÚSCULAS**, **minúsculas**, **Title Case**, **Sentence case**, **Retirar acentuações**, **Limpar espaços duplos**, **Trim** (espaços nas laterais) ou **Limpar + Trim** — tudo desfazível com um único `Ctrl+Z`.
- **Edição com Multicursor (estilo VS Code)**: suporte completo a múltiplos cursores e seleção em bloco no modo Código.
- **Controle de Salvamento (Manual / Auto-save)**: alternância rápida na barra superior entre salvamento manual (`Salvar *` / `Ctrl+S`) e `Auto-save: ON/OFF`, com indicador de alterações pendentes na barra de status.
- **Sticky Header**: cabeçalho colorido fixo no topo (clicável no modo Código para selecionar colunas).
- **Hover Tooltip & Barra de Status**: passe o mouse ou posicione o cursor em qualquer campo para ver o índice (`a1`, `a2`, ...), nome da coluna, número da linha e quantidade de cursores ativos.
- **Align & Shrink**: alinhe visualmente as colunas com espaços ou remova espaços extras (ambos desfazíveis com `Ctrl+Z`).
- **CSVLint**: verifica automaticamente inconsistências no número de colunas e aspas malformadas; clique em qualquer erro para saltar direto para a linha.
- **Console de Consultas SQL / RBQL** (engine segura sem `eval`):
  ```sql
  SELECT a1, a2 WHERE a3 > 100 ORDER BY a3 DESC LIMIT 20
  SELECT DISTINCT Cidade, Nome WHERE Nome CONTAINS 'silva'
  SELECT * WHERE Status != 'cancelado' AND Valor >= 50
  ```
  - Suporta `a1`, `a2`..., `NR` (número da linha) e nomes reais do cabeçalho.
  - Operadores: `=`, `==`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `CONTAINS`, `STARTSWITH`, `ENDSWITH`, `LIKE` (`%`, `_`), `AND`, `OR`, `NOT`, parênteses.
  - Permite **Copiar como tabela Markdown**, **Copiar como CSV** ou **Salvar como novo `.csv`** no Vault.
- **Modo Tabela completo**: leitura com cabeçalho fixo, zebra striping opcional, seleção de colunas, edição célula a célula, adicionar e remover linhas.
- **Exportação direta para Markdown**: botão `Copiar MD` para colar qualquer CSV como tabela formatada em suas notas do Obsidian.

## Atalhos no Modo Código

| Atalho | Ação |
| --- | --- |
| `Ctrl+S` / `Cmd+S` | Salvar arquivo |
| `Alt + Clique` | Adicionar cursor na posição clicada |
| `Shift + Alt + Arrastar` | Seleção retangular / em bloco |
| `Ctrl + Alt + ↑` / `↓` | Adicionar cursor na linha acima / abaixo |
| `Ctrl + D` | Selecionar palavra sob o cursor / próxima ocorrência |
| `Ctrl + Shift + L` | Selecionar todas as ocorrências |
| `Shift + Alt + I` | Inserir cursor no final de cada linha selecionada |
| `Esc` | Voltar para um único cursor |
| `Botão direito` | Abrir menu de ações da coluna |

## Instalação

### Via BRAT (recomendado)
1. Instale o plugin **Obsidian42 - BRAT** na loja de plugins da comunidade.
2. Em **Configurações → BRAT → Add Beta plugin**, cole a URL deste repositório.
3. Ative o **RainbowCSV** em **Configurações → Plugins da comunidade**.

### Manual (via Releases)
1. Baixe os arquivos `main.js`, `manifest.json` e `styles.css` da última [Release](../../releases/latest).
2. Copie-os para a pasta `<seu-vault>/.obsidian/plugins/rainbow-csv/`.
3. Recarregue o Obsidian e ative o **RainbowCSV** em **Configurações → Plugins da comunidade**.

## Publicando uma nova Release

O repositório inclui um workflow do GitHub Actions ([`.github/workflows/release.yml`](./.github/workflows/release.yml)) que cria automaticamente uma Release com `main.js`, `manifest.json` e `styles.css` ao enviar uma tag:

```bash
git tag 2.1.0
git push origin 2.1.0
```

## Licença

MIT — consulte [LICENSE](./LICENSE).
