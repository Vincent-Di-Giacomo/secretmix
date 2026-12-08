# Secret Mix – aggiornamento precisione audio v1.2.0

Questa versione è più conservativa nel trovare l'audio YouTube corrispondente a un brano Spotify.

## Modifiche

- La ricerca YouTube viene eseguita solo dal server Render tramite Chromium. Non usa più i proxy Piped/Invidious per scegliere l'audio Spotify.
- Per la selezione automatica sono richiesti titolo, artista e durata Spotify.
- La durata del candidato YouTube deve differire da quella Spotify al massimo di pochi secondi (3–6 secondi, in base alla durata del brano).
- Le versioni esplicitamente marcate come remix, live, acoustic, instrumental, karaoke, cover, radio edit, extended, demo, sped-up, slowed, nightcore, 8D, mono, stereo o re-recorded non vengono confuse con la versione Spotify quando i marcatori non corrispondono.
- Dopo l'avvio, il player controlla anche la durata reale del video YouTube. Se non corrisponde, interrompe il video, lo scarta e cerca un'altra corrispondenza stretta.
- I vecchi abbinamenti YouTube salvati vengono invalidati al primo caricamento della nuova versione.
- Per evitare un abbinamento approssimativo, se Spotify non espone artista o durata l'app non avvia automaticamente un video.

## Aggiornamento GitHub

1. Sostituisci `index.html` nella root della repository con il nuovo file incluso nell'archivio completo.
2. Sostituisci il contenuto della cartella `secretmix-spotify-extractor` con tutti i file della cartella omonima inclusa nell'archivio.
3. Mantieni `index.html` nella root e il backend nella sottocartella `secretmix-spotify-extractor`.
4. Fai commit sul branch collegato a Render.

## Aggiornamento Render

Non creare un nuovo servizio. Mantieni:

- Root Directory: `secretmix-spotify-extractor`
- Runtime: Docker
- Dockerfile: `Dockerfile` (relativo alla Root Directory)
- Piano: Free ($0)
- Variabile `SECRET_MIX_API_KEY`: conserva lo stesso valore già presente su Render.

Dopo il commit, attendi il deploy automatico oppure usa `Manual Deploy` → `Deploy latest commit`.
Verifica poi `https://TUO-SERVIZIO.onrender.com/health`: deve indicare la versione `1.2.0` e `ready: true`.

## Aggiornamento browser

Apri la web app e forza l'aggiornamento con `Ctrl+F5`. La nuova versione usa una nuova chiave locale e invalida i vecchi ID YouTube memorizzati per i brani Spotify.

## Comportamento intenzionalmente prudente

Se non trova un risultato con titolo/artista sufficientemente coerenti e durata quasi identica, Secret Mix non riproduce un risultato simile. Mostra un avviso invece di farti ascoltare una versione sbagliata.

## Limiti da conoscere

La riproduzione continua a usare YouTube, non il file audio Spotify. La corrispondenza più severa riduce gli errori evidenti (ad esempio un video più corto di 30 secondi), ma non può garantire che due registrazioni con titolo, artista e durata uguali siano lo stesso master audio. Per una verifica assoluta servirebbe un confronto tramite impronta audio o riproduzione autorizzata della registrazione Spotify; questa soluzione senza Premium non può garantire tale identità.

Il server Render Free può andare in sospensione per inattività e dispone di risorse limitate. Non viene richiesto alcun piano a pagamento.
