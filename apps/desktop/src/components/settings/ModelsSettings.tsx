/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useEffect, useState } from 'react'
import { useModelStore } from '../../stores/modelStore'
import { useAppStore } from '../../stores/appStore'
import { formatBytes } from '../../types/offlineModels'
import { CLOUD_PROVIDERS, PROVIDER_IDS, providerInfo } from '../../types/aiProviders'
import { getModelRouting, setModelRouting, type FeatureModelRoute, type FeatureRouteKey } from '../../services/aiService'
import type { ProviderId } from '../../types/aiProtocol'
import { Select, Tabs, type TabItem } from '../ui'
import { ApiKeyRow } from './ApiKeyRow'
import { LocalModels } from './LocalModels'
import { LocalServerSettings } from './LocalServerSettings'
import { SettingsPage, SettingsSection, SettingRow } from './parts'

type ModelRoute = 'local' | 'server' | 'cloud'

const MODEL_TABS: TabItem<ModelRoute>[] = [
    { id: 'local', label: 'On-device model' },
    { id: 'server', label: 'Local server' },
    { id: 'cloud', label: 'Cloud provider' }
]

function routeForTab(requested: string | null): ModelRoute | null {
    if (requested === 'models-server') return 'server'
    if (requested === 'models-cloud') return 'cloud'
    if (requested === 'models-local' || requested === 'models') return 'local'
    return null
}

export function ModelsSettings() {
    const totalSize = useModelStore(s => s.getTotalDownloadedSize())
    const loadedModelId = useModelStore(s => s.loadedModelId)
    const apiKeys = useAppStore(s => s.apiKeys)
    const requested = useAppStore(s => s.settingsTab)
    const [route, setRoute] = useState<ModelRoute>(() => routeForTab(requested) ?? 'local')
    const [routing, setRouting] = useState(() => getModelRouting())

    useEffect(() => {
        const next = routeForTab(requested)
        if (next) setRoute(next)
    }, [requested])

    const updateFeatureRoute = (feature: FeatureRouteKey, value: string) => {
        let nextRoute: FeatureModelRoute = { mode: 'inherit' }
        if (value === 'offline') {
            nextRoute = { mode: 'offline' }
        } else if (value.startsWith('cloud:')) {
            const p = value.slice(6) as ProviderId
            nextRoute = { mode: 'cloud', provider: p }
        }
        setRouting(setModelRouting({ [feature]: nextRoute }))
    }

    const routeSelectValue = (r: FeatureModelRoute) =>
        r.mode === 'offline' ? 'offline' : r.mode === 'cloud' && r.provider ? `cloud:${r.provider}` : 'inherit'

    const routeOptions = [
        { value: 'inherit', label: 'Follow active agent model' },
        { value: 'offline', label: loadedModelId ? `On-device local model (${loadedModelId})` : 'On-device local model (load a GGUF model)' },
        ...PROVIDER_IDS.filter(id => Boolean(apiKeys[id])).map(id => ({
            value: `cloud:${id}`,
            label: id === 'local-server' ? 'Local server (Ollama / LM Studio)' : providerInfo(id).label
        }))
    ]

    return (
        <SettingsPage
            title="Models and keys"
            description="Choose how to connect AI. Download a model, reuse your local server, or bring your own cloud API key. You can change this later."
        >
            <div className="models-tabs">
                <Tabs
                    variant="segmented"
                    ariaLabel="AI setup options"
                    idPrefix="model-setup"
                    items={MODEL_TABS}
                    value={route}
                    onChange={setRoute}
                />
            </div>

            <div id={`model-setup-panel-${route}`} role="tabpanel" aria-labelledby={`model-setup-tab-${route}`}>
                {route === 'cloud' && (
                    <SettingsSection title="Cloud providers" description="Bring your own key. Requests go directly from this machine to the provider, and the key stays in your system keychain.">
                        <div className="key-list">
                            {CLOUD_PROVIDERS.map(p => (
                                <ApiKeyRow
                                    key={p.id}
                                    provider={p.id}
                                    name={p.label === p.vendor ? p.label : `${p.label} (${p.vendor})`}
                                    models={p.models.map(m => m.label).join(', ')}
                                    placeholder={p.keyPlaceholder}
                                    consoleUrl={p.consoleUrl}
                                />
                            ))}
                        </div>
                    </SettingsSection>
                )}
                {route === 'server' && (
                    <SettingsSection title="Connect your local server" description="Use an OpenAI-compatible server running on this computer.">
                        <LocalServerSettings />
                    </SettingsSection>
                )}
                {route === 'local' && (
                    <SettingsSection
                        title="Models on this machine"
                        description={totalSize > 0 ? `${formatBytes(totalSize)} of models downloaded. One model can be loaded at a time.` : 'Download a model to work offline. Smaller models answer faster; larger ones handle harder tasks.'}
                    >
                        <LocalModels />
                    </SettingsSection>
                )}
            </div>

            <SettingsSection
                title="Model routing by feature"
                description="Assign fast local FIM models to inline autocomplete while keeping larger models for the agent or workspace reviews."
            >
                <SettingRow
                    label="Inline autocomplete (Ghost Text)"
                    description="Uses native fill-in-the-middle (FIM) with local GGUF models or low-latency cloud completions without thinking overhead."
                    control={
                        <Select
                            aria-label="Inline autocomplete model route"
                            value={routeSelectValue(routing.autocomplete)}
                            onChange={event => updateFeatureRoute('autocomplete', event.target.value)}
                        >
                            {routeOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </Select>
                    }
                />
                <SettingRow
                    label="Workspace Review & quick helpers"
                    description="Route code review scans and automated fix proposals independently from your main agent chat."
                    control={
                        <Select
                            aria-label="Workspace review model route"
                            value={routeSelectValue(routing.review)}
                            onChange={event => updateFeatureRoute('review', event.target.value)}
                        >
                            {routeOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </Select>
                    }
                />
            </SettingsSection>
        </SettingsPage>
    )
}
