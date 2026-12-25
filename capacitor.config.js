// Scaffold Fase 3 (Android nativo via Capacitor).
// Para gerar o projeto Android (requer Android Studio + JDK):
//   npm i @capacitor/core @capacitor/cli
//   npx cap add android
//   npx cap sync
//   npx cap open android   -> Run no telemóvel/emulador
// A UI web atual (index.html...) é reutilizada tal como está (webDir = raiz).
/** @type {import('@capacitor/cli').CapacitorConfig} */
const config = {
  appId: 'pt.mia.assistente',
  appName: 'Mia',
  webDir: '.',
  server: { androidScheme: 'https' },
  plugins: {},
};
module.exports = config;
