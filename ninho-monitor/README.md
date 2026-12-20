# GEGCamera

Protótipo web/PWA independente para usar dois celulares como câmera e monitor. Não é o AlfredCamera, não promete paridade com recursos pagos e não oferece contas, gravação em nuvem, classificação de choro ou alertas confiáveis em segundo plano.

O vídeo e o áudio usam WebRTC com criptografia de transporte DTLS-SRTP entre os aparelhos. O servidor recebe a sinalização necessária para negociar a conexão, incluindo candidatos ICE e metadados de rede; não armazena nem grava mídia. O STUN público padrão também pode receber o endereço IP e dados de conectividade. Se a rede exigir TURN, o serviço TURN poderá retransmitir pacotes criptografados. Sinalização e metadados de conexão não são conteúdo de mídia.

## Requisitos

- Node.js 20 ou mais recente.
- Um navegador móvel com WebRTC e acesso à câmera/microfone.
- HTTPS para usar câmera e microfone em uma hospedagem pública. `localhost` também é permitido para desenvolvimento no computador.
- Para conexões em redes restritas, um serviço TURN próprio ou confiável. STUN sozinho não funciona em todas as redes.

## Desenvolvimento local

```sh
npm install
npm start
```

Abra `http://localhost:3000` para teste no mesmo computador. Para testar com dois celulares, use o deploy HTTPS descrito abaixo ou um túnel HTTPS confiável apontando para a porta `3000`. Os celulares precisam abrir o mesmo hostname permitido em `ALLOWED_HOSTS`.

Para executar os testes do servidor:

```sh
npm test
```

## Deploy com Docker Compose e Caddy

1. Aponte um registro DNS `A` (e, se aplicável, `AAAA`) do hostname para o servidor. Libere TCP 80/443 e UDP 443 para o Caddy.
2. Copie `.env.example` para `.env`. Defina `SITE_HOST` e `ALLOWED_HOSTS` com o hostname exato, sem esquema ou caminho.
3. Configure `TURN_URLS` com os endereços do seu servidor TURN, por exemplo `turn:turn.example.com:3478?transport=udp`. Gere `TURN_SECRET` aleatório, privado e com pelo menos 32 caracteres. Credenciais TURN temporárias, compatíveis com o mecanismo TURN REST (username com expiração e HMAC-SHA1), são calculadas no servidor e expiram após `TURN_CREDENTIAL_TTL_SECONDS`. Configure o mesmo segredo e mecanismo no servidor TURN. Se não usar TURN, deixe `TURN_URLS` vazio; o arquivo de exemplo não funciona como servidor TURN real.
4. Inicie os serviços:

   ```sh
   docker compose up -d --build
   ```

O Caddy solicita e renova certificados HTTPS automaticamente. O serviço Node não publica uma porta diretamente no host; só o Caddy recebe tráfego externo. Logs:

```sh
docker compose logs -f app caddy
```

Para atualizar o app após mudanças:

```sh
docker compose up -d --build
```

Mantenha `.env` fora do Git, use um `TURN_SECRET` exclusivo e restrinja o painel e as regras de rede do servidor. Não exponha a chave TURN no cliente; a API pública `/api/ice` devolve apenas credenciais temporárias. Revise as políticas e os limites do serviço STUN/TURN contratado.

A configuração Compose executa o container Node sem privilégios, com filesystem somente leitura, healthcheck local e instalação via `npm ci` usando `package-lock.json`. O Caddy acrescenta HSTS nas respostas HTTPS. O hostname e o certificado ainda precisam ser configurados e validados no servidor antes de qualquer uso real.

## Demo no Render (plano gratuito)

Para criar uma demo em um **Web Service** do Render, configure o serviço existente sem adicionar blueprint ou arquivo de deploy à raiz deste repositório:

1. Selecione este repositório e defina **Root Directory** como `ninho-monitor`.
2. Defina **Build Command** como `npm ci`.
3. Defina **Start Command** como `npm start`.
4. Não fixe `PORT`: o Render fornece a variável automaticamente, e o servidor escuta nela.
5. O Render define `RENDER_EXTERNAL_HOSTNAME` com o hostname atribuído ao serviço. O app acrescenta somente esse hostname exato à allowlist; não usa wildcard. O navegador também valida que o `Origin` corresponda ao `Host`, então abra a URL Render do próprio serviço, sem um proxy/domínio alternativo não configurado.
6. Configure `TURN_URLS` e `TURN_SECRET` somente se tiver um TURN próprio já configurado. Não coloque segredo no build, no repositório ou em variáveis `VITE_`/cliente.

No plano gratuito, o serviço pode entrar em suspensão após inatividade. Ao acordar, conexões WebSocket e sessões WebRTC existentes são interrompidas; talvez seja necessário recarregar e parear os aparelhos novamente. O plano gratuito é para demonstração e não garante disponibilidade contínua, monitoramento ou uso como babá eletrônica confiável.

## Segurança e limitações

- O pareamento usa 24 bytes aleatórios criptográficos (192 bits), codificados em 32 caracteres URL-safe. O código é de uso único e expira após dois minutos.
- Após o primeiro pareamento, câmera e monitor recebem uma credencial aleatória independente do código temporário e a guardam somente no armazenamento local do navegador. Ao iniciar a câmera salva ou tocar em “Conectar à câmera salva” no monitor, a sinalização pode ser retomada sem novo código; as credenciais não ficam em URL, fragmento, logs ou cache. A credencial funciona como uma chave de acesso: quem obtiver sua cópia pode tentar retomar o vínculo. “Esquecer” remove somente a cópia daquele navegador; este protótipo não tem revogação central da credencial. O estado de pareamento fica em memória no servidor, mas pode ser reconstruído quando os aparelhos retomam a conexão.
- A câmera gera o QR localmente usando código incluído no app, sem CDN. O link carrega o código somente no fragmento (`#join=...`), que o navegador não envia em requisições HTTP; ao abrir, o app remove o fragmento do histórico e pede confirmação antes de parear. Qualquer detentor do link pode tentar resgatar o código primeiro; compartilhe-o somente com o monitor pretendido. O código manual continua disponível como alternativa.
- WebSocket valida Host e Origin contra a mesma origem permitida, além de limitar tamanho de mensagens, conexões simultâneas e frequência de conexão/mensagens.
- A configuração ICE e as conexões WebSocket têm limites por endereço IP; conexões sem heartbeat são encerradas e o encaminhamento de sinalização aplica limite de backpressure.
- A sinalização tem tipos e formatos restritos. Dados de câmera, controles e áudio não são guardados no servidor.
- O service worker armazena em cache somente HTML, CSS, JavaScript, manifesto e ícone. Respostas da API ICE e WebSocket nunca entram no cache.
- STUN/TURN e os candidatos ICE expõem informações de conectividade, incluindo endereço IP, aos serviços usados e à outra ponta. O STUN padrão é público; use provedores confiáveis e configure TURN próprio quando necessário.
- Os alertas experimentais de movimento e nível de áudio são processados localmente no monitor. A permissão de notificação do sistema é opcional: quando permitida, o app usa a Notifications API com service worker ou a API de notificação da página, se disponível; sem ela, o alerta aparece na interface enquanto a página está aberta. **São notificações locais, não Web Push**: não existe assinatura Push nem servidor de notificações. A análise só gera avisos enquanto a sessão e a página estão executando; o navegador pode suspender vídeo, áudio e timers quando a página perde foco ou a tela bloqueia. No iPhone, notificações web requerem o GEGCamera adicionado à Tela de Início em iOS/iPadOS 16.4 ou posterior; uma aba comum do Safari não garante notificações do sistema. O alerta continua visível na página enquanto ela estiver ativa. No Android, depende da permissão de notificações e do navegador/instalação PWA. Notificações do sistema podem estar silenciadas por configurações ou modos Foco/Não Perturbe.
- A captura da câmera pede `echoCancellation`, `noiseSuppression` e `autoGainControl` como preferências desativadas para preservar sons ambientes; navegadores/dispositivos podem ignorar as preferências. O medidor local de microfone ajuda a confirmar a entrada, mas é apenas indicação de nível, não classificação de som. O monitor remoto precisa reproduzir áudio/vídeo; no iPhone pode ser necessário tocar em iniciar reprodução.
- O app não encerra a sessão em `pagehide`, tenta retomar reprodução/medidor ao voltar à página e reconecta sinalização usando o vínculo salvo. A câmera também tenta reiniciar ICE quando a rota WebRTC falha. Isso não contorna políticas móveis: iOS/Android podem suspender ou interromper câmera, microfone, conexão, timers e áudio em segundo plano; recarregar a página exige iniciar a câmera novamente, e sair do navegador pode suspender ou encerrar a sessão. Mantenha a câmera em primeiro plano, o aparelho ligado à energia e a tela ativa. TURN pode ser necessário em algumas redes. O navegador não oferece garantia de babá eletrônica em segundo plano.
- O monitor pode abrir o vídeo em tela cheia usando API padrão ou WebKit quando o navegador reporta suporte; o comando exige gesto explícito. Se o controle estiver indisponível, mantenha a página aberta ou use um modo PiP do sistema/navegador caso exista. A disponibilidade e persistência de tela cheia variam por Safari/iOS, Chrome/Android, modo PWA e aparelho; não há garantia universal nem funcionamento de mídia em segundo plano.
- Movimento é uma comparação simples entre quadros de vídeo e pode reagir a mudanças de luz ou ruído; sensibilidade mais alta reduz o limiar. O alerta de nível de áudio usa energia RMS e **não detecta nem classifica choro**. Ambos podem falhar e não substituem supervisão.
- O botão Picture-in-Picture (PiP) usa a API de vídeo nativa do navegador quando disponível e deve ser acionado pelo usuário durante a reprodução. A matriz MDN lista `requestPictureInPicture()` no Chrome Android a partir da versão 105 e no Safari a partir de 13.1 (a entrada do Safari iOS é espelhada, não uma garantia para cada modo de instalação). WebView Android não tem suporte listado; o app também tenta a API WebKit prefixada se o aparelho expuser e reportar suporte. Em tempo de execução, a página detecta o recurso; quando indisponível, o botão fica desativado e recomenda tentar controles próprios do navegador/sistema se existirem ou manter a página em primeiro plano. Safari iOS, PWA instalado, WebViews e vídeo WebRTC devem ser testados em cada aparelho real. PiP não garante áudio, captura, WebRTC ou processamento ativos em segundo plano; isso varia por sistema, versão, bateria e políticas do navegador.
- A imagem noturna depende do sensor e da luz disponível. PiP apenas reduz o vídeo para uma janela flutuante; não cria visão noturna nem iluminação infravermelha. Em ambiente escuro, o vídeo de um celular comum pode ficar preto ou ruidoso.
- Zoom e flash só aparecem quando o dispositivo e o navegador informam suporte. Resolução é uma preferência solicitada; o aparelho pode aplicar outra resolução.
- Compatibilidade de rede não é garantida. Se a conexão WebRTC direta falhar, configure TURN. Uma conexão TURN pode retransmitir pacotes, mas o conteúdo de mídia WebRTC permanece criptografado entre os aparelhos.
- Este protótipo não tem autenticação, autorização de usuário, gravação, armazenamento, detecção de choro nem alertas confiáveis. Compartilhe o código somente com a pessoa pretendida e encerre a conexão ao terminar.
- A API de configuração ICE é pública e tem rate limiting, mas não autentica usuários. Credenciais TURN temporárias podem ser solicitadas por visitantes do site; avalie custo, cotas e políticas do seu TURN antes de expô-lo publicamente.
- Uma revisão e testes locais não são certificação de segurança. Antes de produção, defina e proteja DNS/servidor, valide o TLS, configure TURN e limites de custo, monitore logs e atualize imagens/dependências.

## Identificação de choro: avaliação técnica (não implementada)

Esta versão **não classifica choro**. O controle “Volume” apenas detecta nível de áudio acima de um limiar; ele não diferencia choro de fala, ruído, tosse ou outros sons. Não anunciar nem tratar esse controle como detector de choro.

Uma opção candidata para pesquisa é o **YAMNet** do TensorFlow: classifica 521 eventos gerais do AudioSet, incluindo as classes “Baby cry, infant cry” e “Crying, sobbing”. A arquitetura publicada tem 3,7 milhões de pesos e processa janelas de aproximadamente 0,96 s; espera áudio mono a 16 kHz e extração log-mel. Isso mostra que inferência móvel é plausível em princípio, mas não demonstra precisão para um bebê específico, em quarto escuro, com microfone de celular, ruído baixo ou reprodução WebRTC. As métricas gerais do AudioSet não são validação clínica ou operacional para choro infantil.

Não incluí pesos nem runtime. A documentação oficial do MediaPipe Audio Classifier mostra um caminho WebAssembly/JavaScript e usa um modelo YAMNet `.tflite`, mas o exemplo carrega o WASM do jsDelivr e os pesos de Google Cloud; isso não atende uma distribuição offline/autônoma como está. A documentação também apresenta APIs nativas Android e iOS, mas não prova suporte/eficiência do mesmo fluxo em Safari iOS e Chrome Android nas configurações deste PWA. YAMNet espera áudio mono a 16 kHz e patches de cerca de 0,96 s; o primeiro resultado requer aproximadamente 975 ms de áudio. O modelo original tem 3,7 milhões de pesos (isso não confirma o tamanho do arquivo quantizado/convertido). A licença exata e o tamanho do artefato `.tflite` do exemplo não foram confirmados, portanto ele não é baixado nem redistribuído. A licença Apache-2.0 do código do repositório não basta para atribuir a mesma licença aos pesos.

Para uma futura versão estritamente local, a abordagem mais privada seria classificar no aparelho da câmera, junto ao microfone, manter amostras transitórias em memória apenas pelo tempo necessário e enviar ao monitor somente um evento/estado — nunca o áudio bruto para um serviço de inferência. A implementação teria de pedir consentimento explícito e informar claramente quando está ativa. Não se deve prometer funcionamento com tela bloqueada: navegadores móveis suspendem ou limitam páginas, áudio, timers e captura em segundo plano.

Antes de chamar algo de “detecção”, validar com gravações consentidas e licenciadas, separação de teste por bebê/quarto/aparelho, situações noturnas reais e negativos difíceis (fala, resmungos, tosse, ruído ambiente, TV). Medir recall, falsos alertas por noite, latência, bateria/temperatura e continuidade com tela bloqueada nos modelos concretos de iPhone/Safari e Android/Chrome. Definir limites aceitáveis com o usuário; manter aviso de que não substitui supervisão. Fontes: [documentação TensorFlow YAMNet](https://www.tensorflow.org/hub/tutorials/yamnet), [README e métricas do modelo](https://github.com/tensorflow/models/tree/master/research/audioset/yamnet), [MediaPipe Audio Classifier para Web e modelo YAMNet](https://developers.google.com/edge/mediapipe/solutions/audio/audio_classifier), [modelo YAMNet no Kaggle](https://www.kaggle.com/models/google/yamnet/tfLite/classification-tflite), [notificações em Web Apps na Tela de Início no iOS/iPadOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), [Notification.requestPermission() (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission) e [ServiceWorkerRegistration.showNotification() (MDN)](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification).

## Estrutura

- `server.js`: servidor HTTP/WebSocket, pareamento, validação e emissão de configuração ICE.
- `GET /healthz`: verificação simples de disponibilidade do servidor.
- `public/`: aplicação, service worker e manifesto PWA.
- `STYLEGUIDE.md`: paleta, tipografia, componentes, responsividade e acessibilidade visual.
- `Dockerfile`, `docker-compose.yml`, `Caddyfile`: deploy HTTPS opcional.
- `.env.example`: nomes de variáveis sem credenciais operacionais.
