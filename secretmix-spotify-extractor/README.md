# Secret Mix – integrazione Spotify ufficiale v1.3.0

Questa versione sostituisce l'estrazione automatizzata delle pagine Spotify con le integrazioni supportate da Spotify.

## Comportamento

- **Brano Spotify singolo:** usa l'endpoint ufficiale Spotify oEmbed per ottenere titolo e immagine quando disponibili. Il brano viene riprodotto tramite l'Embed ufficiale Spotify; artista, durata e controlli di riproduzione sono mostrati/gestiti da Spotify.
- **Playlist Spotify:** Secret Mix salva il collegamento e incorpora il player ufficiale della playlist. Spotify gestisce elenco, ordine dei brani, disponibilità e riproduzione. L'app non finge di aver importato le singole tracce nel proprio elenco locale.
- **YouTube:** il percorso esistente di importazione e riproduzione YouTube resta invariato.

## Limiti

L'oEmbed ufficiale restituisce informazioni di presentazione (come titolo, immagine e codice embed), non una lista completa di brani con artisti e durate. L'incorporamento della playlist mostra la raccolta dentro il player Spotify, ma non trasferisce ogni elemento nell'elenco interno di Secret Mix.

La riproduzione è effettuata da Spotify. Le condizioni del piano Spotify dell'ascoltatore si applicano: non è possibile garantire l'assenza di annunci, né rimuovere limitazioni dell'account gratuito.

Non vengono eseguiti scraping automatizzati delle pagine Spotify, estrazione di flussi audio o download di brani Spotify.

## Render

- Runtime: Docker
- Root Directory: `secretmix-spotify-extractor`
- Dockerfile Path: `Dockerfile`
- Piano: Free (se si desidera restare a costo zero; il servizio può sospendersi per inattività)
- Environment Variable: `SECRET_MIX_API_KEY` (conserva il valore già configurato)

Dopo il commit su GitHub, Render deve eseguire un nuovo deploy. La route `/health` deve restituire `version: "1.3.0"` e `mode: "official-oembed-only"`.

## Endpoint

- `GET /health` – stato del bridge
- `GET /api/status` – verifica la chiave API
- `GET /api/spotify/oembed?url=<URL_TRACK>` – metadati oEmbed ufficiali di un brano Spotify
