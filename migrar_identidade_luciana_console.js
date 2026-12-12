// ============================================================================
// SELAH — Migração única de identidade profissional (Dra. Luciana Craveiro)
// ============================================================================
// O QUE ISSO FAZ:
// Antes desta atualização, a logomarca (logo-lc.png) era global — aparecia em
// TODOS os documentos gerados por QUALQUER profissional. A assinatura
// cadastrada em "Modelos de documento e assinatura" também era global
// (config/documentos), não pessoal.
//
// A partir desta atualização, cada profissional usa exclusivamente sua
// própria logomarca/assinatura, cadastrada no próprio perfil (aba Usuários →
// "Minha identidade profissional"). Sem isso, a Dra. Luciana deixaria de ver
// sua logomarca/assinatura nos documentos que ela mesma gera — o que violaria
// a exigência de preservar o funcionamento normal da conta dela.
//
// Este script faz essa migração pontual, UMA VEZ: copia a assinatura que já
// estava em config/documentos (se houver) e aponta a logomarca pessoal da
// Dra. Luciana para o mesmo arquivo logo-lc.png que já era usado — sem
// precisar reenviar nenhuma imagem.
//
// COMO USAR:
// 1) Publique o firestore.rules e o storage.rules atualizados primeiro.
// 2) Entre no SELAH (selahclinical.com.br) logado como a Dra. Luciana
//    Craveiro (a conta cujo nome contém "Craveiro").
// 3) Abra o Console do navegador (F12 → aba "Console") NA PÁGINA DO SELAH.
// 4) Cole este script inteiro e pressione Enter.
// 5) Confira a mensagem final. Depois disso, abra Usuários → edite o próprio
//    acesso e confirme que "Minha identidade profissional" já aparece
//    preenchida.
//
// Este script só toca o PRÓPRIO cadastro de quem está logado (regra do
// Firestore não permite mais nada — ninguém consegue usar este script para
// mexer no perfil de outra pessoa). É seguro rodar mais de uma vez
// (idempotente): se a logomarca/assinatura já estiverem cadastradas no
// perfil, ele não sobrescreve.
// ============================================================================

(async function () {
  try {
    if (typeof firebase === 'undefined' || !firebase.auth || !firebase.auth().currentUser) {
      console.error('Você precisa estar logado no SELAH, nesta mesma aba, antes de rodar este script.');
      return;
    }
    const user = firebase.auth().currentUser;
    const db = firebase.firestore();
    const meuUid = user.uid;

    const meuDocRef = db.doc('usuarios/' + meuUid);
    const meuSnap = await meuDocRef.get();
    if (!meuSnap.exists) {
      console.error('Não encontrei seu cadastro em /usuarios/' + meuUid + '. Abortei por segurança.');
      return;
    }
    const meuDados = meuSnap.data();
    const meuNome = (meuDados.nome || '').toLowerCase();
    if (!meuNome.includes('craveiro')) {
      console.warn(
        'Este script foi preparado especificamente para a conta da Dra. Luciana Craveiro, ' +
        'mas a conta logada agora é "' + (meuDados.nome || meuUid) + '".\n' +
        'Se mesmo assim você quiser migrar a logomarca/assinatura antigas para ESTA conta, ' +
        'rode: await window.__forcarMigracaoIdentidade() — mas normalmente isso não é o que você quer.'
      );
      window.__forcarMigracaoIdentidade = () => executarMigracao(db, meuDocRef, meuDados, true);
      return;
    }

    await executarMigracao(db, meuDocRef, meuDados, false);
  } catch (e) {
    console.error('Erro inesperado ao migrar identidade profissional:', e);
  }
})();

async function executarMigracao(db, meuDocRef, meuDados, forcado) {
  const atualizacao = {};
  let algumaCoisaMudou = false;

  // 1) Logomarca: se a conta ainda não tem uma própria, aponta para o mesmo
  //    arquivo estático que já era usado globalmente (logo-lc.png) — nenhuma
  //    imagem nova é enviada, nenhum arquivo é movido.
  if (!meuDados.logomarcaUrl) {
    atualizacao.logomarcaUrl = 'logo-lc.png';
    algumaCoisaMudou = true;
    console.log('→ Logomarca pessoal será definida como "logo-lc.png" (a mesma já usada antes).');
  } else {
    console.log('→ Logomarca pessoal já estava cadastrada — não mexi.');
  }

  // 2) Assinatura: copia a URL que já estava em config/documentos (se houver
  //    e se esta conta ainda não tiver uma assinatura própria cadastrada).
  if (!meuDados.assinaturaUrl) {
    try {
      const cfgSnap = await db.doc('config/documentos').get();
      const cfg = cfgSnap.exists ? cfgSnap.data() : {};
      if (cfg.assinaturaUrl) {
        atualizacao.assinaturaUrl = cfg.assinaturaUrl;
        if (cfg.assinaturaPath) atualizacao.assinaturaPath = cfg.assinaturaPath;
        algumaCoisaMudou = true;
        console.log('→ Assinatura pessoal será copiada da configuração global anterior.');
      } else {
        console.log('→ Não havia assinatura cadastrada na configuração global — nada para copiar.');
      }
    } catch (e) {
      console.warn('Não consegui ler config/documentos (talvez já tenha sido restrito por regra). Pulei a cópia da assinatura.', e);
    }
  } else {
    console.log('→ Assinatura pessoal já estava cadastrada — não mexi.');
  }

  if (!algumaCoisaMudou) {
    console.log('Nada para migrar — esta conta já tem logomarca e assinatura próprias cadastradas (ou não havia nada para copiar). Script concluído sem alterações.');
    return;
  }

  await meuDocRef.update(atualizacao);
  console.log('✅ Migração concluída com sucesso para "' + (meuDados.nome || '') + '". Campos atualizados:', atualizacao);
  console.log('Recarregue a página (F5) para que o cabeçalho e a geração de documentos já usem a identidade migrada.');
}
