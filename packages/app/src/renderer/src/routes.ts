import React from 'react'
import HomeIcon from '@mui/icons-material/Home'
import FolderIcon from '@mui/icons-material/Folder'
import SettingsIcon from '@mui/icons-material/Settings'
import TerminalIcon from '@mui/icons-material/Terminal'
import ContactIcon from '@mui/icons-material/ContactSupport'
import FlashIcon from '@mui/icons-material/FlashOn'
import ArchitectureIcon from '@mui/icons-material/Architecture'
import ChatIcon from '@mui/icons-material/Chat'
import ComfyIcon from '@mui/icons-material/Dvr'
import MainPage from './pages/MainPage/MainPage'
import LegacyProjectWebglRedirectPage from './pages/ProjectCanvasPage/LegacyProjectWebglRedirectPage'
import { AGENT_MANAGEMENT_ROUTE_PATH } from './utils/agentManagementRouting'
import { lazyWithRetry } from './utils/lazyWithRetry'
import {
  LEGACY_PROJECT_WEBGL_ROUTE_PATH,
  PROJECT_CANVAS_ROUTE_PATH
} from './pages/ProjectCanvasPage/projectCanvasRouting'

const ProjectCanvasPage = lazyWithRetry(() => import('./pages/ProjectCanvasPage/ProjectCanvasPage'))
const ModelPage = lazyWithRetry(() => import('./pages/FileBrowserPage/ModelPage'))
const AgentManagementPage = lazyWithRetry(
  () => import('./pages/AgentManagementPage/AgentManagementPage')
)
const SettingsPage = lazyWithRetry(() => import('./pages/SettingsPage/SettingsPage'))
const TerminalPage = lazyWithRetry(() => import('./pages/TerminalPage'))
const ContactPage = lazyWithRetry(() => import('./pages/ContactPage'))
const QAppExecutePage = lazyWithRetry(() => import('./pages/QuickAppPage/QAppExecutePage'))
const QAppDesignPage = lazyWithRetry(() => import('./pages/QuickAppPage/QAppDesignPage'))
const QAppWorkshopPage = lazyWithRetry(() => import('./pages/QuickAppPage/QAppWorkshopPage'))
const ChatPage = lazyWithRetry(() => import('./pages/ChatPage/ChatPage'))
const AppLogPage = lazyWithRetry(() => import('./pages/AppLogPage'))

export type PageType =
  | 'main'
  | 'model'
  | 'settings'
  | 'agent_management'
  | 'terminal'
  | 'comfyui'
  | 'contact'
  | 'qappexecute'
  | 'workshop'
  | 'qappdesign'
  | 'project_canvas'
  | 'project_webgl_legacy'
  | 'chat'
  | 'language'

export interface RouteConfig {
  id: PageType
  path: string
  label: string
  labelKey?: string
  Icon: React.ComponentType
  Page: React.ComponentType
  showInSidebar?: boolean
  onlyWhenComfyUIDirAvailable?: boolean
  onlyWhenPythonCmdAvailable?: boolean
  onlyWhenComfyUICommandAvailable?: boolean
  hideWhenRemoteLLM?: boolean
}

export const routes: RouteConfig[] = [
  {
    id: 'main',
    path: '/',
    label: 'Home',
    labelKey: 'menu.home',
    Icon: HomeIcon,
    Page: MainPage,
    showInSidebar: true
  },
  {
    id: 'model',
    path: '/model',
    label: 'Models',
    labelKey: 'menu.models',
    Icon: FolderIcon,
    Page: ModelPage,
    showInSidebar: true,
    onlyWhenComfyUIDirAvailable: true
  },
  {
    id: 'qappexecute',
    path: '/qappexecute',
    label: 'Quick App',
    labelKey: 'menu.quick_app',
    Icon: FlashIcon,
    Page: QAppExecutePage,
    showInSidebar: true
  },
  {
    id: 'workshop',
    path: '/workshop',
    label: 'Custom App',
    labelKey: 'menu.custom_app',
    Icon: ArchitectureIcon,
    Page: QAppWorkshopPage,
    showInSidebar: false
  },
  {
    id: 'qappdesign',
    path: '/qappdesign',
    label: 'Custom App',
    labelKey: 'menu.custom_app',
    Icon: ArchitectureIcon,
    Page: QAppDesignPage,
    showInSidebar: false
  },
  {
    id: 'project_canvas',
    path: PROJECT_CANVAS_ROUTE_PATH,
    label: 'Project Canvas',
    labelKey: 'menu.canvas',
    Icon: ArchitectureIcon,
    Page: ProjectCanvasPage,
    showInSidebar: false
  },
  {
    id: 'project_webgl_legacy',
    path: LEGACY_PROJECT_WEBGL_ROUTE_PATH,
    label: 'Project WebGL Legacy Redirect',
    Icon: ArchitectureIcon,
    Page: LegacyProjectWebglRedirectPage,
    showInSidebar: false
  },
  {
    id: 'chat',
    path: '/chat',
    label: 'AI Chat',
    labelKey: 'menu.chat',
    Icon: ChatIcon,
    Page: ChatPage,
    showInSidebar: true
  },
  {
    id: 'agent_management',
    path: AGENT_MANAGEMENT_ROUTE_PATH,
    label: 'Agent management',
    Icon: SettingsIcon,
    Page: AgentManagementPage,
    showInSidebar: false
  },
  {
    id: 'settings',
    path: '/settings',
    label: 'Settings',
    labelKey: 'menu.settings',
    Icon: SettingsIcon,
    Page: SettingsPage,
    showInSidebar: true
  },
  {
    id: 'terminal',
    path: '/terminal',
    label: 'Terminal',
    labelKey: 'menu.terminal',
    Icon: TerminalIcon,
    Page: AppLogPage,
    showInSidebar: true
  },
  {
    id: 'comfyui',
    path: '/comfyui',
    label: 'ComfyUI',
    labelKey: 'menu.comfyui',
    Icon: ComfyIcon,
    Page: TerminalPage,
    showInSidebar: true,
    onlyWhenComfyUIDirAvailable: true,
    onlyWhenPythonCmdAvailable: true,
    onlyWhenComfyUICommandAvailable: true
  },
  {
    id: 'contact',
    path: '/contact',
    label: 'Contact',
    labelKey: 'menu.contact',
    Icon: ContactIcon,
    Page: ContactPage,
    showInSidebar: true
  }
]

export const getRouteByPath = (path: string): RouteConfig | undefined =>
  routes.find((route) => route.path === path)

export const getRouteById = (id: PageType): RouteConfig | undefined =>
  routes.find((route) => route.id === id)

export const getSidebarRoutes = (): RouteConfig[] => routes.filter((route) => route.showInSidebar)

export const getPathById = (id: PageType): string => getRouteById(id)?.path || '/'

export const getIdByPath = (path: string): PageType => getRouteByPath(path)?.id || 'main'
