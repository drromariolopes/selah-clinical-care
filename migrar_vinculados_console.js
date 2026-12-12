// MIGRAÇÃO ÚNICA — preencher "vinculados" nos pacientes já cadastrados.
//
// QUANDO RODAR: só depois de publicar o novo firestore.rules no Firebase
// Console (o que já inclui a permissão que deixa a conta principal corrigir
// o campo "vinculados").
//
// COMO RODAR:
// 1) Abra selahclinical.com.br e faça login com drromariolopes@gmail.com
//    (a conta principal).
// 2) Abra o DevTools (F12 ou clique direito → Inspecionar) → aba "Console".
// 3) Cole TODO este arquivo ali e aperte Enter.
// 4) Espere aparecer "Concluído." no console — é rápido, roda uma vez só.
// 5) Pode fechar o DevTools depois. É seguro rodar de novo por engano: quem
//    já tem "vinculados" preenchido é pulado (não altera nada).
//
// O QUE ELE FAZ: para cada paciente que ainda não tem o campo "vinculados",
// olha quem já registrou evolução nele (autorUid) e vincula exatamente esses
// médicos — ninguém perde acesso ao que já é legitimamente seu. Paciente sem
// nenhuma evolução registrada (cadastro muito recente, sem autor
// identificável) fica vinculado só à conta principal; se precisar, você
// mesmo adiciona o médico certo depois pela aba Prontuários normalmente.

(async function migrarVinculados(){
  if (typeof db === 'undefined' || typeof auth === 'undefined') {
    console.error('Rode isto no Console da aba do SELAH já aberta e logada — não funciona em outra página.');
    return;
  }
  if (!auth.currentUser) {
    console.error('Faça login primeiro (de preferência com a conta principal) e rode de novo.');
    return;
  }
  const meuUid = auth.currentUser.uid;
  const snap = await db.collection('pacientes').get();
  let corrigidos = 0, jaOk = 0, semEvolucao = 0;
  for (const doc of snap.docs) {
    const p = doc.data();
    if (Array.isArray(p.vinculados)) { jaOk++; continue; }
    const uids = new Set();
    (p.evolucoes || []).forEach(ev => { if (ev && ev.autorUid) uids.add(ev.autorUid); });
    if (uids.size === 0) { uids.add(meuUid); semEvolucao++; }
    await db.doc('pacientes/' + doc.id).update({ vinculados: Array.from(uids) });
    corrigidos++;
    console.log('Vinculado:', p.nome, '->', Array.from(uids));
  }
  console.log(
    `Concluído. Corrigidos agora: ${corrigidos} (dos quais sem evolução / só conta principal: ${semEvolucao}). ` +
    `Já estavam OK antes: ${jaOk}.`
  );
})();
