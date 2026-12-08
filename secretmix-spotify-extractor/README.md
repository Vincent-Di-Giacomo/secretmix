# Secret Mix – servizio di estrazione Spotify

Questo servizio locale permette a Secret Mix di leggere i metadati dei brani e le playlist **pubbliche** usando un browser automatizzato (Chromium/Playwright). Non usa Spotify Developer Dashboard, OAuth o un account Spotify Premium.

> È un estrattore non ufficiale delle pagine pubbliche Spotify. Spotify può cambiare il sito e interrompere il funzionamento. Il servizio dichiara una playlist completa soltanto quando riesce a confrontare il numero di brani letti con il totale mostrato da Spotify. In caso contrario restituisce un errore con i dati parziali e Secret Mix non li importa automaticamente.

## Requisiti

- Node.js 22 o successivo
- Connessione Internet
- Windows, macOS o Linux

## Avvio su Windows

1. Estrai la cartella `secretmix-spotify-extractor` in una posizione stabile.
2. Apri il Prompt dei comandi dentro quella cartella.
3. Esegui:

```bat
npm install
npx playwright install chromium
npm start
```

4. Lascia aperta la finestra del terminale mentre usi Secret Mix.
5. Verifica che il servizio risponda aprendo nel browser `http://127.0.0.1:8787/health`.
6. In Secret Mix premi **Server Spotify** e lascia `http://127.0.0.1:8787` come indirizzo. Premi **Verifica e salva**.

Il server rimane attivo soltanto finché il terminale è aperto. Per fermarlo premi `CTRL+C`.

## Utilizzo da GitHub Pages e da Electron

- Aprendo Secret Mix su GitHub Pages nello stesso PC in cui è in esecuzione il servizio, configura come URL `http://127.0.0.1:8787`.
- Anche la versione Electron può utilizzare lo stesso servizio locale.
- Il browser può chiedere di autorizzare la connessione alla rete locale: consentila per Secret Mix.
- Se vuoi che la web app funzioni anche sui telefoni o sui PC di altre persone, il servizio deve essere distribuito su un hosting che supporti Node.js e Chromium/Playwright. GitHub Pages ospita solo file statici e non può eseguire questo servizio.

## Hosting remoto (facoltativo)

Usa un hosting/container che supporti Playwright e Chromium. Imposta:

- `PORT`: porta fornita dall'hosting (di solito automatica)
- `HOST=0.0.0.0`: necessario in un container; è già impostato nel Dockerfile
- `SECRET_MIX_API_KEY`: una password lunga e casuale, obbligatoria per un server esposto pubblicamente

Dopo il deploy, configura in Secret Mix l'URL HTTPS del servizio e la stessa chiave API. Non pubblicare la chiave in un repository GitHub. Un servizio remoto pubblico può consumare CPU e memoria: mantieni la chiave attiva.

Il `Dockerfile` incluso usa l'immagine ufficiale Playwright con Chromium già installato.

## Limiti

- Sono supportate playlist pubbliche consultabili senza login. Le playlist private, i contenuti soggetti a restrizioni geografiche e le playlist che Spotify non mostra agli utenti anonimi non sono importabili da questo sistema.
- Il servizio tenta di scorrere tutta la lista. Se Spotify non mostra il conteggio o il numero di brani letto non coincide con il totale, l'importazione viene segnalata come incompleta e non viene aggiunta automaticamente.
- Non vengono scaricati file audio da Spotify. Secret Mix continua a cercare la corrispondenza su YouTube e a riprodurla tramite il player YouTube.
- Nessun estrattore non ufficiale può garantire il funzionamento permanente contro i cambiamenti del sito Spotify.

## Endpoint

- `GET /health`
- `POST /api/spotify/track` con `{ "url": "https://open.spotify.com/track/..." }`
- `POST /api/spotify/playlist` con `{ "url": "https://open.spotify.com/playlist/..." }`

Le playlist restituite contengono `complete`, `totalTracks`, `foundTracks` e `tracks`. I duplicati vengono mantenuti quando la pagina espone la posizione della riga.
