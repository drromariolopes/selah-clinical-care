/**
 * SELAH — Backup institucional automático (Camada 2)
 * ----------------------------------------------------------------
 * Este arquivo roda no Firebase Cloud Functions (backend), NÃO no navegador —
 * por isso não depende do computador do profissional nem de abas abertas.
 *
 * O que faz, todos os dias às 03:00 (horário de Brasília):
 *   1. Lê as coleções do Firestore (pacientes, agenda, usuarios, auditlog,
 *      config) usando o Admin SDK (acesso de servidor, não passa pelas
 *      regras do Firestore — por isso o cliente NUNCA deve ter permissão de
 *      escrever em backupLogs/ nem em backups/ no Storage: só esta function).
 *   2. Monta um único arquivo JSON e grava em backups/<AAAA-MM-DD>/backup.json.gz
 *      (comprimido), num bucket do Cloud Storage que é logicamente separado
 *      do banco de dados do Firestore em si — se um documento for apagado por
 *      engano ou corrompido no Firestore, o arquivo do dia anterior continua
 *      intacto no Storage.
 *   3. Confere a integridade: depois de subir, lê o arquivo de volta e
 *      recalcula o checksum SHA-256, comparando com o que foi calculado antes
 *      do upload — só marca como "sucesso" se as duas batem. Isto responde
 *      diretamente ao requisito "não considerar um backup concluído apenas
 *      porque o upload foi iniciado".
 *   4. Grava um documento em backupLogs/<AAAA-MM-DD> com: status (sucesso |
 *      erro), hora de início/fim, tamanho do arquivo, checksum, quantidade de
 *      registros por coleção, e a mensagem de erro (se houver). O painel
 *      "Central de Backup e Recuperação" do app lê esta coleção para montar
 *      o status/alertas mostrados ao administrador.
 *   5. Aplica a retenção configurável (padrão 30 dias): apaga pastas de
 *      backup mais antigas que o limite, para não crescer o Storage
 *      indefinidamente. O limite pode ser mudado em config/backup.retencaoDias
 *      (documento do Firestore, editável só por admin — mesma trava das
 *      outras configurações administrativas do app).
 *
 * O QUE ISTO *NÃO* FAZ (limitações importantes, por honestidade técnica):
 *   - Não é um backup "fora da Google/Firebase": o bucket do Storage está na
 *     mesma conta do Google Cloud do projeto Firebase. Protege contra erro
 *     humano, bug de aplicação, exclusão acidental de documento e corrupção
 *     de dados — NÃO protege contra um comprometimento total da própria
 *     conta Google Cloud. Para esse nível de redundância seria preciso um
 *     segundo provedor de nuvem totalmente separado (fora do escopo deste
 *     arquivo; ver relatório final para uma alternativa simples: baixar o
 *     backup institucional periodicamente para fora do Google, por exemplo
 *     por um export manual ou agendado para outro provedor).
 *   - Não cobre arquivos do Storage fora de /backups (fotos de assinatura,
 *     anexos de documentos etc. já ficam em Storage, mas esta function não
 *     copia esses arquivos para dentro do pacote de backup — ver seção 9 do
 *     pedido original: "não presumir que o backup do banco inclui
 *     automaticamente todos os arquivos armazenados no Storage"). Se o
 *     volume de anexos for pequeno, isto pode ser estendido depois.
 *   - Não envia e-mail/SMS de alerta sozinho (não há nenhum serviço de e-mail
 *     configurado neste projeto). O documento de log marca `alerta: true`
 *     quando algo dá errado ou atrasa, e o painel admin do app mostra isso
 *     com destaque; para um alerta de verdade (e-mail, WhatsApp, Slack), veja
 *     a função `enviarAlerta()` abaixo — está pronta para receber uma URL de
 *     webhook (ex.: Slack/Discord/Zapier) assim que o administrador tiver uma.
 *
 * COMO IMPLANTAR (o Claude não tem acesso de deploy — isto fica pronto para
 * você publicar você mesmo):
 *   1. Instale o Firebase CLI (`npm install -g firebase-tools`), se ainda
 *      não tiver.
 *   2. Na pasta do projeto: `firebase login` e depois `firebase use app-menthora`
 *      (ou o alias que você já usa para este projeto).
 *   3. O plano Firebase precisa ser "Blaze" (pago por uso) para Cloud
 *      Functions agendadas — o plano gratuito "Spark" não permite. Mesmo no
 *      Blaze, este uso é tipicamente centavos por mês (1 execução/dia).
 *   4. `firebase deploy --only functions,firestore:rules,storage`
 */

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const crypto = require('crypto');
const zlib = require('zlib');

admin.initializeApp();
const db = admin.firestore();
const bucket = admin.storage().bucket();

// Coleções incluídas no backup institucional. Ajuste aqui se novas coleções
// clínicas/administrativas forem criadas no app no futuro.
const COLECOES_BACKUP = ['pacientes', 'agenda', 'usuarios', 'auditlog', 'config'];

const RETENCAO_PADRAO_DIAS = 30;

function hojeISO() {
  // Data no fuso de Brasília, formato AAAA-MM-DD, usada como "id" do backup
  // (garante no máximo 1 backup completo "oficial" por dia — idempotente se
  // a function for reexecutada no mesmo dia por uma falha anterior).
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Ponto de extensão para alerta real (e-mail/Slack/WhatsApp). Sem webhook
// configurado, só registra no log do Cloud Functions (visível no Firebase
// Console → Functions → Logs) e no documento de backupLogs, que o painel
// admin do app já mostra com destaque.
async function enviarAlerta(mensagem) {
  logger.error('[ALERTA BACKUP SELAH] ' + mensagem);
  try {
    const cfg = await db.doc('config/backup').get();
    const webhook = cfg.exists ? cfg.data().webhookAlerta : null;
    if (webhook) {
      await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '🔴 SELAH — ' + mensagem }),
      });
    }
  } catch (e) {
    logger.error('Falha ao tentar enviar alerta externo (não crítico): ' + e.message);
  }
}

async function executarBackupCompleto() {
  const inicio = Date.now();
  const dataId = hojeISO();
  const contagens = {};
  const dados = { geradoEm: new Date().toISOString(), colecoes: {} };

  for (const nome of COLECOES_BACKUP) {
    const snap = await db.collection(nome).get();
    dados.colecoes[nome] = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
    contagens[nome] = snap.size;
  }

  const jsonBuffer = Buffer.from(JSON.stringify(dados));
  const checksumAntes = sha256(jsonBuffer);
  const comprimido = zlib.gzipSync(jsonBuffer);

  const caminho = `backups/${dataId}/backup.json.gz`;
  const file = bucket.file(caminho);
  await file.save(comprimido, {
    contentType: 'application/gzip',
    metadata: { metadata: { checksumSha256: checksumAntes, geradoEm: dados.geradoEm } },
  });

  // Verificação de integridade de verdade: baixa de volta e recalcula o hash
  // do conteúdo DESCOMPRIMIDO, comparando com o que foi calculado antes do
  // upload — só agora o backup é considerado concluído.
  const [baixado] = await file.download();
  const descomprimido = zlib.gunzipSync(baixado);
  const checksumDepois = sha256(descomprimido);
  const integro = checksumDepois === checksumAntes;

  if (!integro) {
    throw new Error('Falha na verificação de integridade: checksum do arquivo salvo não confere com o original.');
  }

  const fimMs = Date.now() - inicio;
  await db.doc('backupLogs/' + dataId).set({
    status: 'sucesso',
    tipo: 'completo',
    iniciadoEm: new Date(inicio).toISOString(),
    duracaoMs: fimMs,
    caminhoStorage: caminho,
    tamanhoBytes: comprimido.length,
    checksumSha256: checksumAntes,
    integridadeVerificada: true,
    contagens,
    alerta: false,
  });

  logger.info(`Backup institucional de ${dataId} concluído e verificado (${comprimido.length} bytes).`);
  return { dataId, tamanhoBytes: comprimido.length, contagens };
}

async function aplicarRetencao() {
  const cfg = await db.doc('config/backup').get();
  const dias = (cfg.exists && cfg.data().retencaoDias) || RETENCAO_PADRAO_DIAS;
  const limite = Date.now() - dias * 24 * 60 * 60 * 1000;

  const [arquivos] = await bucket.getFiles({ prefix: 'backups/' });
  const porApagar = arquivos.filter((f) => {
    const criado = new Date(f.metadata.timeCreated).getTime();
    return criado < limite;
  });
  await Promise.all(porApagar.map((f) => f.delete().catch((e) => logger.error('Erro ao apagar ' + f.name + ': ' + e.message))));
  if (porApagar.length) logger.info(`Retenção: ${porApagar.length} arquivo(s) de backup com mais de ${dias} dias removido(s).`);
  return porApagar.length;
}

// Execução agendada diária. Fuso America/Sao_Paulo já embutido no agendamento
// (não depende do fuso do servidor).
exports.backupDiarioSelah = onSchedule(
  { schedule: '0 3 * * *', timeZone: 'America/Sao_Paulo', retryCount: 3, memory: '512MiB', timeoutSeconds: 300 },
  async () => {
    try {
      await executarBackupCompleto();
      await aplicarRetencao();
    } catch (e) {
      logger.error('Backup institucional FALHOU: ' + e.message);
      await db.doc('backupLogs/' + hojeISO()).set(
        {
          status: 'erro',
          tipo: 'completo',
          erro: e.message,
          falhouEm: new Date().toISOString(),
          alerta: true,
        },
        { merge: true }
      );
      await enviarAlerta('O backup institucional diário falhou: ' + e.message);
      throw e; // permite que o próprio Cloud Functions registre/retente conforme retryCount
    }
  }
);

// Callable HTTPS: permite ao administrador disparar um backup completo
// manualmente pelo painel ("Fazer backup agora"), sem esperar o horário
// agendado — por exemplo, antes de uma migração ou atualização do app.
// Exige custom claim de admin (ver nota de implantação abaixo) OU, na falta
// dela, confere o campo `admin` do próprio doc de usuário via Firestore —
// mantém a mesma régua de autorização usada no resto do app.
exports.backupManualSelah = onCall({ timeoutSeconds: 300, memory: '512MiB' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Faça login para executar esta ação.');
  const perfilSnap = await db.doc('usuarios/' + request.auth.uid).get();
  const dadosPerfil = perfilSnap.exists ? perfilSnap.data() : {};
  const souAdmin = dadosPerfil.admin === true;
  const souContaPrincipal = (request.auth.token.email || '').toLowerCase() === 'drromariolopes@gmail.com';
  if (!souAdmin && !souContaPrincipal) {
    throw new HttpsError('permission-denied', 'Só um administrador pode disparar um backup manual.');
  }
  try {
    const resultado = await executarBackupCompleto();
    return { ok: true, ...resultado };
  } catch (e) {
    await enviarAlerta('Backup manual disparado por ' + request.auth.uid + ' falhou: ' + e.message);
    throw new HttpsError('internal', 'Falha ao gerar o backup: ' + e.message);
  }
});
