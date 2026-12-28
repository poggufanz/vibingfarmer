// Every kit piece on one page, inside the real shell surfaces. Open /visual/?fixture=kit
// (add &theme=forest for dark). Sample values only; nothing here reads a wallet or a network.
import { useState } from 'react'
import {
  Button,
  Card,
  Dialog,
  EmptyState,
  Field,
  Meter,
  MoneyFigure,
  Page,
  PageSkeleton,
  Row,
  RowList,
  Segmented,
  SolidIcon,
  StatGroup,
  Status,
  StatusNotice,
} from '../src/ui/index.js'

const VIEWS = [
  { value: 'pieces', label: 'Pieces' },
  { value: 'loading', label: 'Loading' },
]

function KitDialog({ open, onClose }) {
  return (
    <Dialog
      open={open}
      title="Stop access for Sprout?"
      description="Sprout can no longer move your money. Its deposit stays where it is."
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="danger" onClick={onClose}>
            Stop access
          </Button>
        </>
      }
    />
  )
}

function Pieces() {
  const [amount, setAmount] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const invalid = amount !== '' && !/^\d+(\.\d+)?$/.test(amount)
  return (
    <>
      <Card title="Figures" lede="One large number per page." aside={<Status>On</Status>}>
        <div className="pc-money-hero">
          <MoneyFigure
            state="current"
            amount={{ units: '12405000000', token: 'USDC', decimals: 7 }}
          />
        </div>
        <StatGroup
          items={[
            { label: 'Live supply APY', value: '8.12%' },
            { label: 'Vault fee', value: '0%' },
            { label: 'Net APY', value: null, note: 'No read yet' },
          ]}
        />
        <Meter label="Budget left" pct={17} />
      </Card>

      <Card title="Rows" lede="The whole row opens. A line separates rows, never a box.">
        <RowList label="Agents">
          <Row
            icon={<SolidIcon name="plant" />}
            title="Sprout"
            detail="Autofarm vault"
            value="620.40 USDC"
            onClick={() => setDialogOpen(true)}
          />
          <Row
            icon={<SolidIcon name="crew" />}
            title="Clover"
            detail="Autofarm vault"
            value={<Status tone="warn">Access ends today</Status>}
            onClick={() => setDialogOpen(true)}
          />
          <Row title="Daily report" detail="Sent each morning" action={<Button>Edit</Button>} />
        </RowList>
      </Card>

      <Card title="Status" lede="Normal is a dot and a word. Only a problem gets a filled badge.">
        <div className="vf-action-row">
          <Status>Working</Status>
          <Status tone="off">Idle</Status>
          <Status tone="warn">Needs a look</Status>
          <Status tone="danger">Stopped</Status>
        </div>
        <StatusNotice state="warning" title="Fees are not sponsored right now">
          You can still review a plan. Submitting waits until the sponsor is back.
        </StatusNotice>
      </Card>

      <Card title="Controls">
        <Field
          label="Amount"
          suffix="USDC"
          inputMode="decimal"
          placeholder="0"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          hint="You have 3,482.75 USDC."
          error={invalid ? 'Use numbers only, for example 250.' : undefined}
        />
        <div className="vf-action-row">
          <Button variant="primary">Build my plan</Button>
          <Button onClick={() => setDialogOpen(true)}>Open dialog</Button>
          <Button variant="danger">Revoke grant</Button>
          <Button variant="primary" disabled>
            Not ready
          </Button>
        </div>
      </Card>

      <Card title="Nothing yet">
        <EmptyState
          title="No activity yet"
          action={<Button variant="primary">Put money to work</Button>}
        >
          Deposits, harvests and withdrawals show up here.
        </EmptyState>
      </Card>
      <KitDialog open={dialogOpen} onClose={() => setDialogOpen(false)} />
    </>
  )
}

export function KitFixture() {
  const [view, setView] = useState('pieces')
  return (
    <main data-fixture="kit" style={{ background: 'var(--vf-shell)', minHeight: '100dvh' }}>
      <Page title="UI kit" lede="The pieces every page is built from." meta="Sample data">
        <Segmented label="Kit view" options={VIEWS} value={view} onChange={setView} />
        {view === 'loading' ? <PageSkeleton label="Loading sample…" /> : <Pieces />}
      </Page>
    </main>
  )
}
