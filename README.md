# Bipagem da expedição · Refer

Controle interno da expedição para as etiquetas do Mercado Livre.

- **Bipe 1 (impressão):** registra cada etiqueta impressa como "em aberto".
- **Bipe 2 (doca):** marca o pacote como pronto para a coleta. Se a venda foi cancelada, mostra o alerta vermelho.
- **Pendências:** o que falta sair, separado entre hoje e dias anteriores, mais as canceladas a retirar.
- **Painel do gestor:** contas do ML, operadores, histórico e alertas.
- A cada 5 minutos o sistema reconfere no ML as etiquetas em aberto (cancelamentos) e as já coletadas (se o ML registrou a saída; sem registro em 24 h vira "divergente").

## Rodar no computador (modo simulado)

```
npm install
npm start
```

Abra http://localhost:3000 e entre com `admin` / `1234`. Sem as chaves do ML o sistema usa dados de exemplo; envio terminado em `99` simula venda cancelada.

## Colocar no ar (Render)

1. Suba esta pasta num repositório Git e crie um **Web Service** no Render (build `npm install`, start `npm start`).
2. Adicione um **disco persistente** montado em `/var/data` (sem ele o banco se perde a cada deploy).
3. Variáveis de ambiente:

| Variável | Valor |
|---|---|
| `BASE_URL` | endereço público, ex. `https://expedicao.refercomercio.com.br` |
| `DB_PATH` | `/var/data/bipagem.db` |
| `SESSION_SECRET` | um texto longo e aleatório |
| `ADMIN_NOME` / `ADMIN_PIN` | login inicial do gestor (PIN só com números) |
| `ML_CLIENT_ID` / `ML_CLIENT_SECRET` | do aplicativo criado no painel de desenvolvedor do ML |
| `CONTAS` | `refer1,refer2` (padrão) |

4. No aplicativo do ML, cadastre a URL de redirecionamento `BASE_URL/ml/callback`.
5. Entre como gestor, abra **Painel do gestor** e toque em **Conectar** para cada conta (logado no ML com a conta correspondente).
6. Aponte o subdomínio (CNAME) para o serviço do Render.

## Página de entrada na Tray

`tray-menu.html` é o trecho de HTML para colar numa página da Tray. Troque o endereço pelo do sistema.

## Ainda não validado

- A integração com o ML foi escrita conforme a API pública, mas **não foi testada com contas reais**. Validar no primeiro uso: leitura do código da etiqueta, consulta de envio e venda, e detecção de cancelamento.
- A leitura por câmera depende do navegador do celular e exige HTTPS. O campo de digitação funciona com leitor de mão (USB ou Bluetooth).
