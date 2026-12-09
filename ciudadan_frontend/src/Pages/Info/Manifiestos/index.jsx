import React, { useEffect, useLayoutEffect, useState } from 'react';
import { Link as RouterLink, useParams, useNavigate, useLocation } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import { Alert, Box, Button, Card, Chip, Container, FormControl, InputLabel, MenuItem, Select, Stack, Typography } from '@mui/material';
import MenuBookRoundedIcon from '@mui/icons-material/MenuBookRounded';
import DownloadRoundedIcon from '@mui/icons-material/DownloadRounded';
import OpenInNewRoundedIcon from '@mui/icons-material/OpenInNewRounded';
import ArrowBackRoundedIcon from '@mui/icons-material/ArrowBackRounded';
import catalogo from './catalogo.json';

const RUTA = '/manifiestos';
const anclaLibro = (id) => id === 'mexico-independiente' ? 'independientes' : id;
const BASE_WEB = 'https://www.ciudadan.org';
const BASE_PUBLICA = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const recurso = (ruta) => `${Capacitor.isNativePlatform() ? BASE_WEB : BASE_PUBLICA}/publicaciones/${ruta}`;
const lector = (libro, edicion) => `${RUTA}/${libro.id}/${edicion.lang}`;
const verde = '#b6ee61';
const tenue = '#b8c5b7';
const borde = '#34463a';
const acciones = { borderColor: '#789458', color: '#e5f5dc', '&:hover': { borderColor: verde, backgroundColor: '#263822' } };
const principal = { backgroundColor: verde, color: '#14200c', '&:hover': { backgroundColor: '#d4ffa0' } };
const panel = { border: `1px solid ${borde}`, borderRadius: 3, background: 'linear-gradient(135deg,#19291e,#111815 75%)', color: '#f1f5ee', boxShadow: 'none' };

function SelectorIdioma({ libro, edicion, onChange }) {
  if (!edicion) return null;
  if (!libro.multilingual || libro.editions.length === 1) {
    return <Box sx={{ minHeight: 44, display: 'flex', alignItems: 'center' }}><Chip label={edicion.label} size="small" sx={{ color: tenue, borderColor: borde }} variant="outlined" /></Box>;
  }
  return <FormControl size="small" sx={{ minWidth: 190, maxWidth: '100%', '& .MuiInputLabel-root': { color: tenue }, '& .MuiOutlinedInput-root': { color: '#fff', '& fieldset': { borderColor: borde }, '&:hover fieldset': { borderColor: verde } }, '& .MuiSelect-icon': { color: verde } }}>
    <InputLabel id={`idioma-${libro.id}`}>Otros idiomas</InputLabel>
    <Select labelId={`idioma-${libro.id}`} label="Otros idiomas" value={edicion.lang} onChange={(e) => onChange(e.target.value)}>
      {libro.editions.map((item) => <MenuItem key={item.lang} value={item.lang}><span lang={item.lang} dir={item.dir}>{item.label}</span></MenuItem>)}
    </Select>
  </FormControl>;
}

function Portada({ libro, edicion, destacada }) {
  const [reverso, setReverso] = useState(false);
  useEffect(() => setReverso(false), [edicion?.lang]);
  const imagen = reverso && libro.back ? libro.back : edicion?.cover || libro.cover;
  return <Stack spacing={1} alignItems="center" sx={{ minWidth: 0 }}>
    {imagen && <Box component="img" src={recurso(imagen)} alt={`${reverso ? 'Contraportada' : 'Portada'} de ${edicion?.title || libro.title}`} loading={destacada ? 'eager' : 'lazy'} sx={{ width: '100%', maxWidth: destacada ? 310 : 190, aspectRatio: '2 / 3', maxHeight: destacada ? 460 : 290, objectFit: 'contain', borderRadius: 1, boxShadow: '0 12px 30px #0006' }} />}
    {libro.back && <Button size="small" onClick={() => setReverso(!reverso)} sx={{ color: tenue, textTransform: 'none' }}>{reverso ? 'Ver portada' : 'Ver contraportada'}</Button>}
  </Stack>;
}

function Ficha({ libro, destacada = false }) {
  const [idioma, setIdioma] = useState(libro.editions[0]?.lang || 'es');
  const edicion = libro.editions.find((e) => e.lang === idioma) || libro.editions[0];
  return <Card component="article" id={anclaLibro(libro.id)} sx={{ ...panel, scrollMarginTop: { xs: 110, md: 140 }, p: { xs: 2.5, md: destacada ? 4.5 : 3 } }}>
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: destacada ? 'minmax(180px, 310px) minmax(0,1fr)' : 'minmax(130px, 190px) minmax(0,1fr)' }, gap: { xs: 2.5, md: destacada ? 5 : 3 }, alignItems: 'center' }}>
      <Portada libro={libro} edicion={edicion} destacada={destacada} />
      <Stack spacing={1.8} sx={{ minWidth: 0 }}>
        <Typography variant="overline" sx={{ color: verde, letterSpacing: '.12em', fontWeight: 800 }}>{libro.label}</Typography>
        <Typography component={destacada ? 'h2' : 'h3'} variant={destacada ? 'h3' : 'h5'} sx={{ fontWeight: 850, lineHeight: 1.12, overflowWrap: 'anywhere', fontSize: destacada ? { xs: '2rem', md: '3rem' } : undefined }}>{libro.title}</Typography>
        <Typography sx={{ color: '#dce9d8', fontWeight: 600 }}>{libro.subtitle}</Typography>
        {libro.author && <Typography variant="body2" sx={{ color: '#e6bb78' }}>{libro.author}</Typography>}
        <Typography sx={{ color: tenue, lineHeight: 1.65 }}>{libro.description}</Typography>
        {edicion ? <>
          <SelectorIdioma libro={libro} edicion={edicion} onChange={setIdioma} />
          {edicion.lang !== 'es' && <Typography lang={edicion.lang} dir={edicion.dir} variant="body2" sx={{ color: verde, alignSelf: 'flex-start' }}>{edicion.title}</Typography>}
          <Typography variant="caption" sx={{ color: tenue }}>{edicion.pages} páginas · {(edicion.bytes / 1048576).toFixed(1)} MiB · PDF gratuito</Typography>
          <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1.2}>
            <Button component={RouterLink} to={lector(libro, edicion)} variant="contained" startIcon={<MenuBookRoundedIcon />} sx={principal}>Leer en línea</Button>
            <Button component="a" href={recurso(edicion.pdf)} download={edicion.pdf.split('/').pop()} variant="outlined" startIcon={<DownloadRoundedIcon />} sx={acciones}>Descargar PDF</Button>
          </Stack>
          {libro.external && <Button component="a" href={libro.external} target="_blank" rel="noopener noreferrer" endIcon={<OpenInNewRoundedIcon />} sx={{ ...acciones, alignSelf: 'flex-start' }}>Conoce Independientes.mx</Button>}
        </> : <>
          <Typography variant="body2" sx={{ color: '#e6bb78' }}>Edición completa pendiente de incorporación.</Typography>
          <Button component="a" href={libro.external} target="_blank" rel="noopener noreferrer" endIcon={<OpenInNewRoundedIcon />} variant="outlined" sx={{ ...acciones, alignSelf: 'flex-start' }}>Conoce Independientes.mx</Button>
        </>}
      </Stack>
    </Box>
  </Card>;
}

function Visor({ libro, edicion }) {
  const url = recurso(edicion.pdf);
  const navigate = useNavigate();
  const cambio = (valor) => {
    const siguiente = libro.editions.find((e) => e.lang === valor);
    if (siguiente) navigate(lector(libro, siguiente));
  };
  return <Stack spacing={2.5}>
    <Button component={RouterLink} to={RUTA} startIcon={<ArrowBackRoundedIcon />} sx={{ color: verde, alignSelf: 'flex-start' }}>Todas las publicaciones</Button>
    <Box sx={{ ...panel, p: { xs: 2, md: 3 } }}>
      <Typography variant="overline" sx={{ color: verde }}>{libro.label} · {edicion.label}</Typography>
      <Typography component="h1" variant="h4" lang={edicion.lang} dir={edicion.dir} sx={{ fontWeight: 800, mb: 2 }}>{edicion.title}</Typography>
      <Stack direction="row" useFlexGap flexWrap="wrap" alignItems="center" spacing={1.5}>
        <SelectorIdioma libro={libro} edicion={edicion} onChange={cambio} />
        <Button component="a" href={url} target="_blank" rel="noopener noreferrer" startIcon={<OpenInNewRoundedIcon />} variant="outlined" sx={acciones}>Abrir PDF</Button>
        <Button component="a" href={url} download={edicion.pdf.split('/').pop()} startIcon={<DownloadRoundedIcon />} variant="contained" sx={principal}>Descargar PDF</Button>
      </Stack>
    </Box>
    {!Capacitor.isNativePlatform() && <Box component="iframe" key={url} src={url} title={`Lector PDF: ${edicion.title}`} sx={{ width: '100%', height: 'min(80dvh, 1100px)', minHeight: 480, border: `1px solid ${borde}`, borderRadius: 2, display: 'block', background: '#222' }} />}
    <Typography variant="body2" sx={{ color: tenue }}>Si el visor de tu dispositivo no muestra el documento, utiliza «Abrir PDF» o descárgalo para leerlo sin conexión.</Typography>
  </Stack>;
}

export default function Manifiestos() {
  const { libro: slug, idioma } = useParams();
  const { hash, search } = useLocation();
  useLayoutEffect(() => {
    if (slug) return;
    const requested = hash.slice(1) || new URLSearchParams(search).get('obra');
    const targetId = requested === 'mexico-independiente' ? 'independientes' : requested;
    if (!targetId || !catalogo.some((b) => anclaLibro(b.id) === targetId)) return;
    const move = () => document.getElementById(targetId)?.scrollIntoView({ block: 'start', behavior: 'instant' });
    move();
    const frame = window.requestAnimationFrame(move);
    return () => window.cancelAnimationFrame(frame);
  }, [slug, hash, search]);
  const libro = catalogo.find((b) => b.id === slug);
  const edicion = libro?.editions.find((e) => e.lang === idioma);
  useEffect(() => {
    const anterior = document.title;
    document.title = edicion ? `${edicion.title} · Ciudadan` : 'Manifiestos · Ciudadan';
    return () => { document.title = anterior; };
  }, [edicion]);
  return <Box component="main" sx={{ background: 'radial-gradient(ellipse at top right,#233521 0%,#0c1410 43%)', color: '#f1f5ee', minHeight: '75vh', py: { xs: 3, md: 6 } }}>
    <Container maxWidth="lg">
      {slug ? (edicion ? <Visor libro={libro} edicion={edicion} /> : <Stack spacing={2}><Alert severity="info">Esta edición aún no está disponible.</Alert><Button component={RouterLink} to={RUTA} sx={{ color: verde }}>Volver a la biblioteca</Button></Stack>) : <Stack spacing={4}>
        <Box>
          <Typography variant="overline" sx={{ color: verde, fontWeight: 800, letterSpacing: '.16em' }}>Biblioteca abierta · Ciudadan</Typography>
          <Typography component="h1" variant="h3" sx={{ fontWeight: 900, fontSize: { xs: '2.25rem', md: '3.3rem' }, lineHeight: 1.08, mt: 1, mb: 2 }}>Ideas para construir <Box component="span" sx={{ color: verde }}>otros mundos posibles.</Box></Typography>
          <Typography sx={{ color: tenue, maxWidth: 720, fontSize: { xs: '1rem', md: '1.1rem' } }}>Aquí encontrarás los manifiestos y ensayos que acompañan la propuesta de Ciudadan. Lee, descarga, comparte y participa en la construcción colectiva de alternativas.</Typography>
        </Box>
        <Ficha libro={catalogo[0]} destacada />
        <Typography component="h2" variant="h5" sx={{ fontWeight: 800 }}>Publicaciones complementarias</Typography>
        {catalogo.slice(1).map((item) => <Ficha key={item.id} libro={item} />)}
        <Card sx={{ ...panel, p: { xs: 2.5, md: 4 } }}>
          <Stack spacing={2}>
            <Typography component="h2" variant="h5" sx={{ fontWeight: 800 }}>La transformación se construye en comunidad.</Typography>
            <Typography sx={{ color: tenue }}>Conoce las iniciativas de Ciudadan, comparte estas publicaciones y participa desde tus propias capacidades, circunstancias y posibilidades.</Typography>
            <Stack direction="row" useFlexGap flexWrap="wrap" spacing={1.5}>
              <Button component={RouterLink} to="/info/quienes" variant="contained" sx={principal}>Conoce Ciudadan</Button>
              <Button component="a" href="https://asamblea.ciudadan.org" target="_blank" rel="noopener noreferrer" variant="outlined" sx={acciones}>Participa en la asamblea</Button>
              <Button component="a" href="https://independientes.mx/" target="_blank" rel="noopener noreferrer" variant="outlined" sx={acciones}>Independientes.mx</Button>
            </Stack>
          </Stack>
        </Card>
      </Stack>}
    </Container>
  </Box>;
}
