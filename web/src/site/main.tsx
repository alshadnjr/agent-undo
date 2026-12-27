import '@fontsource-variable/gabarito'
import '@fontsource-variable/spline-sans-mono'
import { createRoot } from 'react-dom/client'
import '../shared/base.css'
import './site.css'
import { App } from './App.tsx'

createRoot(document.getElementById('root')!).render(<App />)
