/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { useAppStore } from '../../stores/appStore'
import { roomOwner } from '../../services/secureRoomId'
import { Badge, Button, Field, TextInput } from '../ui'

interface InviteSectionProps {
    spaceId: string
    onGenerateLink: (options?: { passwordProtected?: boolean }) => { url: string; code: string } | null
}

export default function InviteSection({ spaceId, onGenerateLink }: InviteSectionProps) {
    const spaceName = useAppStore(s => s.currentSpace?.name)
    const [copied, setCopied] = useState<'link' | 'code' | null>(null)
    const protectedRoom = useAppStore(s => s.currentSpace?.passwordProtected ?? false)
    const invite = onGenerateLink({ passwordProtected: protectedRoom })

    const copy = async (text: string, which: 'link' | 'code') => {
        await navigator.clipboard.writeText(text)
        setCopied(which)
        setTimeout(() => setCopied(null), 1800)
    }

    if (!invite) {
        return <p className="collab-note">This workspace is local. Create a fresh desktop workspace and send its v3 invitation to your members.</p>
    }

    return (
        <div className="collab-pane">
            <header className="collab-pane__head">
                <h3>Invite people to {spaceName}</h3>
                <p>Share the invitation, then keep the owner’s desktop online to approve new members.</p>
            </header>

            <Field label="Invite link" hint="Opens the secure workspace invitation in Kalynt.">
                {id => (
                    <div className="collab-copy">
                        <TextInput id={id} mono readOnly value={invite.url} onFocus={e => e.currentTarget.select()} />
                        <Button variant="primary" icon={copied === 'link' ? <Check size={14} /> : <Copy size={14} />} onClick={() => copy(invite.url, 'link')}>
                            {copied === 'link' ? 'Copied' : 'Copy link'}
                        </Button>
                    </div>
                )}
            </Field>

            <Field label="Room code" hint="For people who prefer to type it in “Join a session”.">
                {id => (
                    <div className="collab-copy">
                        <TextInput id={id} mono readOnly value={invite.code} onFocus={e => e.currentTarget.select()} />
                        <Button icon={copied === 'code' ? <Check size={14} /> : <Copy size={14} />} onClick={() => copy(invite.code, 'code')}>
                            {copied === 'code' ? 'Copied' : 'Copy code'}
                        </Button>
                    </div>
                )}
            </Field>

            <Field label="Owner fingerprint">{() => <code style={{ overflowWrap: 'anywhere' }}>{roomOwner(spaceId)}</code>}</Field>
            <div className="collab-callout">
                {protectedRoom ? (
                    <>
                        <Badge tone="success">Password protected</Badge>
                        <p>Share the room password separately, for example by phone. It is not part of the link.</p>
                    </>
                ) : (
                    <>
                        <Badge>Owner approval</Badge>
                        <p>The owner approves each new member. Room traffic is encrypted with MLS.</p>
                    </>
                )}
            </div>

        </div>
    )
}
