import type { Prisma } from '@prisma/client';

export interface JuiceShopStarterChallengeSpec {
  slug: string;
  name: string;
  description: string;
  category: string;
  difficulty: 'Easy' | 'Medium';
  points: number;
  runtimeType: 'DOCKER';
  proxmoxNode: 'AUTO';
  connectionType: 'HTTP';
  dockerImage: string;
  internalPort: number;
  cpuCores: number;
  ramMB: number;
  diskGB: number;
  verificationType: 'AUTO_CHECK';
  autoCheckType: 'HTTP_API';
  autoCheckConfig: Prisma.InputJsonValue;
}

const DEFAULT_JUICE_IMAGE = 'bkimminich/juice-shop:v16.0.0';

function makeJuiceChallenge(params: {
  slug: string;
  name: string;
  category: string;
  description: string;
  juiceShopChallengeKey: string;
  difficulty?: 'Easy' | 'Medium';
  points?: number;
}): JuiceShopStarterChallengeSpec {
  const difficulty = params.difficulty ?? 'Easy';
  // Faza 23: Sfidat Easy vlerësohen me 500 pikë dhe sfidat Medium (Juice Shop) me 1000 pikë.
  const defaultPoints = difficulty === 'Medium' ? 1000 : 500;
  return {
    slug: params.slug,
    name: params.name,
    description: params.description,
    category: params.category,
    difficulty,
    points: params.points ?? defaultPoints,
    runtimeType: 'DOCKER',
    proxmoxNode: 'AUTO',
    connectionType: 'HTTP',
    dockerImage: DEFAULT_JUICE_IMAGE,
    internalPort: 3000,
    cpuCores: 1,
    ramMB: 1024,
    diskGB: 8,
    verificationType: 'AUTO_CHECK',
    autoCheckType: 'HTTP_API',
    autoCheckConfig: {
      path: '/api/Challenges',
      method: 'GET',
      expectedStatus: 200,
      juiceShopMode: true,
      juiceShopMinSolved: 1,
      juiceShopChallengeKey: params.juiceShopChallengeKey,
    },
  };
}

export const JUICE_SHOP_STARTER_CHALLENGES: JuiceShopStarterChallengeSpec[] = [
  makeJuiceChallenge({
    slug: 'juice-01-score-board',
    name: '1. Score Board',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'scoreBoardChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon rrugën direkte apo emrin e skedarit JS (edhe për BLOKU 3 të Sia AI).
    description:
      'Zbuloni një faqe të fshehur të aplikacionit që nuk shfaqet në menunë kryesore, duke inspektuar burimet e klientit përmes mjeteve të zhvilluesit (DevTools) të shfletuesit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-02-dom-xss',
    name: '2. DOM XSS',
    category: 'XSS',
    juiceShopChallengeKey: 'localXssChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon fushën e kërkimit apo payload-in (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një rrjedhë të pasigurt të të dhënave nga një burim (Source) i kontrolluar nga përdoruesi te një destinacion (Sink) në DOM, dhe demonstroni një dobësi DOM-based XSS në aplikacion.',
  }),
  makeJuiceChallenge({
    slug: 'juice-03-bonus-payload',
    name: '3. Bonus Payload',
    category: 'XSS',
    juiceShopChallengeKey: 'xssBonusChallenge',
    // Vala C (Anti-Spoiler): heq emrin specifik të platformës së jashtme (pa zbuluar fushën, tag-un iframe apo URL-në).
    description:
      'Demonstroni anashkalimin e filtrave bazë të HTML5 në DOM duke injektuar një luajtës mediatik nga një platformë e jashtme muzikore/audio përmes elementeve HTML të lejuara.',
  }),
  makeJuiceChallenge({
    slug: 'juice-04-privacy-policy',
    name: '4. Privacy Policy',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'privacyPolicyChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon hapat direktë (regjistrim / login / menu e përdoruesit).
    description:
      'Gjeni dhe lexoni dokumentin e politikës së privatësisë duke kryer hartëzim sistematik (Application Mapping) të zonave publike dhe atyre pas autentikimit të aplikacionit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-05-error-handling',
    name: '5. Error Handling',
    category: 'Security Misconfiguration',
    juiceShopChallengeKey: 'errorHandlingChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon apostrofin apo fushën login (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një trajtim të papërshtatshëm gabimesh (Improper Error Handling) që shkakton ekspozimin e një stack trace ose detajeve të brendshme të serverit në përgjigjen HTTP.',
  }),
  makeJuiceChallenge({
    slug: 'juice-06-confidential-document',
    name: '6. Confidential Document',
    category: 'Sensitive Data Exposure',
    juiceShopChallengeKey: 'confidentialDocumentChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon direktorinë /ftp apo emrin e skedarit (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni dhe aksesoni një dokument konfidencial të kompanisë të ekspozuar gabimisht në një direktori ose burim statik të pambrojtur të serverit web.',
  }),
  makeJuiceChallenge({
    slug: 'juice-07-zero-stars',
    name: '7. Zero Stars',
    category: 'Improper Input Validation',
    juiceShopChallengeKey: 'zeroStarsChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon faqen Customer Feedback, endpoint-in apo DevTools/Burp (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një rast ku validimi i inputeve zbatohet vetëm në ndërfaqen e përdoruesit (client-side) dhe dërgoni një vlerë jashtë diapazonit të lejuar drejt serverit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-08-repetitive-registration',
    name: '8. Repetitive Registration',
    category: 'Improper Input Validation',
    juiceShopChallengeKey: 'repetitiveRegistrationChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon endpoint-in /api/Users, repeatPassword apo fushën e fjalëkalimit (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një rast ku konsistenca mes fushave të lidhura (cross-field validation) kontrollohet vetëm në klient dhe verifikoni si reagon serveri ndaj të dhënave jokonsistente.',
  }),
  makeJuiceChallenge({
    slug: 'juice-09-outdated-allowlist',
    name: '9. Outdated Allowlist',
    category: 'Unvalidated Redirects',
    juiceShopChallengeKey: 'redirectCryptoCurrencyChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon /redirect?to=... apo URL-në e vjetruar të kriptomonedhave (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një dobësi të ridrejtimit të pavaliduar (Unvalidated Redirect / Open Redirect) ku një allowlist e vjetruar lejon ridrejtimin drejt një destinacioni të jashtëm të panevojshëm.',
  }),
  makeJuiceChallenge({
    slug: 'juice-10-bully-chatbot',
    name: '10. Bully Chatbot',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'bullyChatbotChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon /#/chatbot, Account → Login, Support Chat apo kupon (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një dobësi të logjikës së biznesit dhe anti-automatizimit (Broken Anti-Automation) te një asistent virtual i automatizuar dhe verifikoni si reagon ndaj ndërveprimeve të përsëritura.',
  }),
  makeJuiceChallenge({
    slug: 'juice-11-admin-section',
    name: '11. Admin Section',
    category: 'Broken Access Control',
    juiceShopChallengeKey: 'adminSectionChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon rrugën /#/administration apo emrat e komponentëve në bundle (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një dobësi të kontrollit të aksesit (Broken Access Control / Forced Browsing) duke zbuluar dhe vizituar një zonë administrative të fshehur nga menyja kryesore e aplikacionit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-12-view-basket',
    name: '12. View Basket',
    category: 'Broken Access Control',
    juiceShopChallengeKey: 'basketAccessChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon /rest/basket/... apo çelësin konkret në storage (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një dobësi të autorizimit në nivel objekti (IDOR / BOLA) duke manipuluar identifikuesin e një burimi për të aksesuar të dhëna që i përkasin një përdoruesi tjetër.',
  }),
  makeJuiceChallenge({
    slug: 'juice-13-login-admin',
    name: '13. Login Admin',
    category: 'Injection',
    juiceShopChallengeKey: 'loginAdminChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon payload SQLi apo email-in e administratorit (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një dobësi SQL Injection (Authentication Bypass) në procesin e autentikimit, ku manipulimi i hyrjes ndryshon logjikën e pyetësorit SQL në server.',
  }),
  makeJuiceChallenge({
    slug: 'juice-14-exposed-metrics',
    name: '14. Exposed Metrics',
    category: 'Sensitive Data Exposure',
    juiceShopChallengeKey: 'exposedMetricsChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon rrugën e telemetrisë apo emrat e metrikave të sfidës (edhe për BLOKU 3 të Sia AI).
    description:
      'Identifikoni një ekspozim të të dhënave të ndjeshme ku një endpoint monitorimi dhe telemetrie (Monitoring / Observability) mbetet i aksesueshëm publikisht pa autentikim në prodhim.',
  }),
  makeJuiceChallenge({
    slug: 'juice-15-missing-encoding',
    name: '15. Missing Encoding',
    category: 'Improper Input Validation',
    juiceShopChallengeKey: 'missingEncodingChallenge',
    // Përshkrim Anti-Spoiler: nuk zbulon emrin e skedarit/imazhit apo karakterin specifik të rrugës reale të sfidës.
    description:
      'Identifikoni një rast ku trajtimi i pasaktë i karaktereve të rezervuara në URL (Missing URL / Percent-Encoding) pengon ngarkimin e një burimi statik derisa rruga të kodohet saktë.',
  }),
  makeJuiceChallenge({
    slug: 'juice-16-security-policy',
    name: '16. Security Policy',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'securityPolicyChallenge',
    // Përshkrim Anti-Spoiler: orienton te RFC 8615 / RFC 9116 pa zbuluar rrugën ekzakte të skedarit.
    description:
      'Zbuloni politikën e raportimit të dobësive (Coordinated Vulnerability Disclosure / RFC 9116) duke shfrytëzuar konventat standarde të direktorive të rezervuara të serverit web (RFC 8615 Well-Known URIs).',
  }),
  makeJuiceChallenge({
    slug: 'juice-17-mass-dislike',
    name: '17. Mass Dislike',
    category: 'Broken Anti-Automation',
    juiceShopChallengeKey: 'massDislikeChallenge',
    // Përshkrim Anti-Spoiler: orienton te mungesa e Rate Limiting dhe Idempotencës pa zbuluar endpoint-in apo ID-të reale.
    description:
      'Identifikoni një dobësi të tipit Broken Anti-Automation ku mungesa e kufizimit të frekuencës (Rate Limiting) dhe e idempotencës lejon përsëritjen në masë ose me shpejtësi të lartë të një veprimi vlerësimi në API pa u frenuar nga serveri.',
  }),
  makeJuiceChallenge({
    slug: 'juice-18-directory-listing',
    name: '18. Directory Listing',
    category: 'Broken Access Control',
    juiceShopChallengeKey: 'directoryListingChallenge',
    // Përshkrim Anti-Spoiler: orienton te CWE-548 / Autoindex pa zbuluar direktorinë apo skedarët e fshehur të sfidës.
    description:
      'Identifikoni një dobësi të tipit Directory Listing / Autoindex Exposure (CWE-548) ku një web server ekspozon listën e skedarëve të një direktorie statike pa kufizim aksesi.',
  }),
  makeJuiceChallenge({
    slug: 'juice-19-web3-sandbox',
    name: '19. Web3 Sandbox',
    category: 'Security through Obscurity',
    juiceShopChallengeKey: 'web3SandboxChallenge',
    // Përshkrim Anti-Spoiler: orienton te CWE-656 pa zbuluar rrugën ekzakte apo komponentin real të sfidës.
    description:
      'Identifikoni një dobësi të tipit Security through Obscurity (CWE-656) ku një mjedis eksperimental/sandbox lihet i ekspozuar në kodin e klientit pa lidhje të dukshme në menunë kryesore.',
  }),
  makeJuiceChallenge({
    slug: 'juice-20-forged-feedback',
    name: '20. Forged Feedback',
    category: 'Broken Access Control',
    juiceShopChallengeKey: 'forgedFeedbackChallenge',
    // Përshkrim Anti-Spoiler: orienton te Identity Spoofing (CWE-284 / CWE-639) pa zbuluar endpoint-in apo ID-në viktimë.
    description:
      'Identifikoni një dobësi të tipit Identity Spoofing / Hidden Field & JSON Payload Tampering (CWE-284 / CWE-639) ku serveri i beson identifikuesit të autorit të dërguar nga klienti në trupin e kërkesës në vend që ta nxjerrë nga sesioni i autentikuar.',
  }),
  makeJuiceChallenge({
    slug: 'juice-21-login-jim',
    name: '21. Login Jim',
    category: 'Injection',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'loginJimChallenge',
    // Përshkrim Anti-Spoiler (Faza 23): fokusohet te Targeted SQL Injection (CWE-89) + OSINT pa zbuluar email-in apo payload-in.
    description:
      'Demonstroni një dobësi Targeted SQL Injection (CWE-89) në mekanizmin e autentikimit duke kombinuar zbulimin e informacionit publik të përdoruesve (OSINT / komente ose të dhëna të ekspozuara) me manipulimin e pyetësorit SQL për të hyrë në llogarinë e një përdoruesi specifik (jo administratorit të parë të tabelës).',
  }),
  makeJuiceChallenge({
    slug: 'juice-22-login-bender',
    name: '22. Login Bender',
    category: 'Injection',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'loginBenderChallenge',
    // Përshkrim Anti-Spoiler (Faza 24): orienton te OSINT / Contextual Correlation + Targeted SQL Injection (CWE-89) pa zbuluar email-in apo payload-in.
    description:
      'Demonstroni një dobësi Targeted SQL Injection (CWE-89) duke korreluar të dhënat e kontekstit publik të aplikacionit (OSINT / Contextual Correlation dhe konvencionet e emërtimit të llogarive) me analizën e sjelljes së parser-it SQL për të autentikuar një përdorues specifik.',
  }),
  makeJuiceChallenge({
    slug: 'juice-23-password-strength',
    name: '23. Password Strength',
    category: 'Broken Authentication',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'weakPasswordChallenge',
    // Përshkrim Anti-Spoiler (Faza 25): orienton te Weak Password Requirements (CWE-521) pa zbuluar kredencialet apo llogarinë e objektivit.
    description:
      'Identifikoni dhe shfrytëzoni një dobësi të tipit Weak Password Requirements / Broken Authentication (CWE-521), ku mungesa e politikave të forta të fjalëkalimeve lejon përdorimin e kredencialeve të parashikueshme ose të dobëta në llogari të rëndësishme të aplikacionit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-24-five-star-feedback',
    name: '24. Five-Star Feedback',
    category: 'Broken Access Control',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'fiveStarFeedbackChallenge',
    // Përshkrim Anti-Spoiler (Faza 26): orienton te BFLA (OWASP API5) mbi operacionet DELETE/PUT pa zbuluar endpoint-et apo rrugët reale.
    description:
      'Identifikoni dhe shfrytëzoni një dobësi të tipit Broken Function Level Authorization (BFLA — OWASP API5 / CWE-285), ku operacione shkatërruese në API (si fshirja ose modifikimi me DELETE/PUT) mbi vlerësimet ose burimet nuk mbrohen me verifikim roli ose pronësie në backend.',
  }),
  makeJuiceChallenge({
    slug: 'juice-25-weird-crypto',
    name: '25. Weird Crypto',
    category: 'Cryptographic Issues',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'weirdCryptoChallenge',
    // Përshkrim Anti-Spoiler (Faza 27): orienton te OWASP A02 / CWE-327 pa zbuluar skemën specifike të sfidës apo formularin e raportimit.
    description:
      'Identifikoni një dobësi të tipit Cryptographic Failures / Broken or Risky Cryptographic Algorithms (OWASP A02 / CWE-327), ku përdorimi i algoritmeve të vjetruara, të pasigurta ose skemave të thjeshta të kodimit në vend të standardeve moderne ekspozon konfidencialitetin dhe integritetin e të dhënave.',
  }),
  makeJuiceChallenge({
    slug: 'juice-26-deprecated-interface',
    name: '26. Deprecated Interface',
    category: 'Security Misconfiguration',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'deprecatedInterfaceChallenge',
    // Përshkrim Anti-Spoiler (Faza 28): orienton te OWASP A05 / API9 (Improper Inventory Management) pa zbuluar endpoint-in, rrugën apo formatin konkret të sfidës.
    description:
      'Identifikoni një dobësi të tipit Security Misconfiguration / Improper Inventory Management (OWASP A05 / API9), ku një ndërfaqe ose format i vjetruar i shkëmbimit të të dhënave (legacy / deprecated interface) lihet aktiv në prodhim pa u çaktivizuar dhe pranon kërkesa jashtë rrugës moderne të aplikacionit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-27-reflected-xss',
    name: '27. Reflected XSS',
    category: 'XSS',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'reflectedXssChallenge',
    // Përshkrim Anti-Spoiler (Faza 29): orienton te Reflected XSS (CWE-79 / WSTG-INPV-01) pa zbuluar rrugën, parametrin konkret apo payload-in e sfidës.
    description:
      'Identifikoni dhe demonstroni një dobësi të tipit Reflected Cross-Site Scripting (CWE-79 / WSTG-INPV-01), ku një parametër i dërguar në URL ose në kërkesën HTTP pasqyrohet menjëherë në faqen e rezultateve pa kodim të sigurt të daljes (Output Encoding).',
  }),
  makeJuiceChallenge({
    slug: 'juice-28-csrf',
    name: '28. CSRF',
    category: 'Broken Access Control',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'csrfChallenge',
    // Përshkrim Anti-Spoiler (Faza 30): orienton te Cross-Site Request Forgery (CWE-352 / WSTG-SESS-05) pa zbuluar endpoint-in, fushën apo HTML-në e sfidës.
    description:
      'Identifikoni dhe demonstroni një dobësi të tipit Cross-Site Request Forgery (CWE-352 / WSTG-SESS-05), ku një kërkesë shtet-ndryshuese (state-changing request) nga një origjinë e jashtme pranohet nga serveri pa verifikuar qëllimin e përdoruesit (Anti-CSRF token, SameSite cookies ose header-i Origin).',
  }),
  makeJuiceChallenge({
    slug: 'juice-29-manipulate-basket',
    name: '29. Manipulate Basket',
    category: 'Broken Access Control',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'basketManipulateChallenge',
    // Përshkrim Anti-Spoiler (Faza 31): orienton te HPP / Duplicate JSON Keys & Parser Differentials (CWE-235 / CWE-436) pa zbuluar endpoint-in apo fushat reale të sfidës.
    description:
      'Identifikoni dhe shfrytëzoni një dobësi të tipit HTTP Parameter Pollution (HPP) / Duplicate JSON Keys & Parser Differential (CWE-235 / CWE-436), ku mospërputhja mes mënyrës si shtresa e validimit dhe shtresa e databazës interpretojnë parametrat ose çelësat e dyfishtë lejon manipulimin e burimit të një përdoruesi tjetër.',
  }),
  makeJuiceChallenge({
    slug: 'juice-30-admin-registration',
    name: '30. Admin Registration',
    category: 'Broken Access Control',
    difficulty: 'Medium',
    points: 1000,
    juiceShopChallengeKey: 'adminRegistrationChallenge',
    // Përshkrim Anti-Spoiler (Faza 32): orienton te Mass Assignment / Autobinding (CWE-915 / OWASP API3 BOPLA) pa zbuluar endpoint-in apo emrin real të fushës së privilegjit.
    description:
      'Identifikoni dhe demonstroni një dobësi të tipit Mass Assignment / Autobinding (CWE-915 / OWASP API3: BOPLA), ku kalimi i drejtpërdrejtë i trupit të kërkesës së regjistrimit në modelin e databazës lejon injektimin e atributeve të privilegjuara që nuk janë të dukshme në formularin e klientit.',
  }),
];
