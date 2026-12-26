import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { api, type CustomerHistory, type JobPayment, type Product, type RepairJobRecord, type RepairServiceReport, type RepairStatus, type ServiceCategory, type ServiceJobRecord, type ServiceJobStatus, type ServiceRecord, type User } from './api'

type RepairServicesMode = 'repairs' | 'serviceJobs' | 'quickServices' | 'serviceCatalog' | 'customerHistory' | 'jobReports'

interface Props {
  mode: RepairServicesMode
  user: User
  products: Product[]
}

type ReportPeriod = 'daily' | 'weekly' | 'monthly' | 'yearly'

function localDateValue(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function reportPeriodBounds(period: ReportPeriod, now = new Date()) {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const start = new Date(end)
  if (period === 'weekly') start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
  if (period === 'monthly') start.setDate(1)
  if (period === 'yearly') {
    start.setMonth(0)
    start.setDate(1)
  }
  return { startDate: localDateValue(start), endDate: localDateValue(end) }
}

const repairNextStatus: Partial<Record<RepairStatus, RepairStatus>> = {
  RECEIVED: 'UNDER_DIAGNOSIS',
  UNDER_DIAGNOSIS: 'AWAITING_CUSTOMER_APPROVAL',
  AWAITING_CUSTOMER_APPROVAL: 'IN_REPAIR',
  AWAITING_PARTS: 'IN_REPAIR',
  IN_REPAIR: 'COMPLETED',
  COMPLETED: 'READY_FOR_COLLECTION',
  READY_FOR_COLLECTION: 'COLLECTED',
}

const serviceNextStatus: Partial<Record<ServiceJobStatus, ServiceJobStatus>> = {
  RECEIVED: 'UNDER_DIAGNOSIS',
  UNDER_DIAGNOSIS: 'AWAITING_CUSTOMER_APPROVAL',
  AWAITING_CUSTOMER_APPROVAL: 'IN_PROGRESS',
  IN_PROGRESS: 'COMPLETED',
  COMPLETED: 'READY_FOR_COLLECTION',
  READY_FOR_COLLECTION: 'COLLECTED',
}

function money(cents: number) {
  return new Intl.NumberFormat('en-KE', { style: 'currency', currency: 'KES' }).format(cents / 100)
}

function cents(value: string) {
  const normalized = value.trim().replace(/,/g, '')
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null
  const [whole, fraction = ''] = normalized.split('.')
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(result) ? result : null
}

function RepairServices({ mode, user, products }: Props) {
  const [customers, setCustomers] = useState<Array<Record<string, unknown>>>([])
  const [categories, setCategories] = useState<ServiceCategory[]>([])
  const [services, setServices] = useState<ServiceRecord[]>([])
  const [repairJobs, setRepairJobs] = useState<RepairJobRecord[]>([])
  const [serviceJobs, setServiceJobs] = useState<ServiceJobRecord[]>([])
  const [technicians, setTechnicians] = useState<Array<{ id: string; name: string; phone: string }>>([])
  const [selectedRepairId, setSelectedRepairId] = useState('')
  const [selectedServiceId, setSelectedServiceId] = useState('')
  const [selectedRepairDetail, setSelectedRepairDetail] = useState<RepairJobRecord | null>(null)
  const [selectedServiceDetail, setSelectedServiceDetail] = useState<ServiceJobRecord | null>(null)
  const [customerHistory, setCustomerHistory] = useState<CustomerHistory | null>(null)
  const [report, setReport] = useState<RepairServiceReport | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [repairSearch, setRepairSearch] = useState('')
  const [serviceSearch, setServiceSearch] = useState('')
  const [repairForm, setRepairForm] = useState({
    customerId: '', deviceType: '', brand: '', model: '', imei: '', serialNumber: '',
    reportedProblem: '', physicalCondition: '', accessoriesReceived: '', estimated: '', labour: '',
  })
  const [diagnosis, setDiagnosis] = useState('')
  const [approvalNotes, setApprovalNotes] = useState('')
  const [completionNotes, setCompletionNotes] = useState('')
  const [collectionName, setCollectionName] = useState('')
  const [warrantyDays, setWarrantyDays] = useState('30')
  const [customerApproved, setCustomerApproved] = useState(false)
  const [technicianId, setTechnicianId] = useState('')
  const [partForm, setPartForm] = useState({ productId: '', quantity: '1' })
  const [serviceForm, setServiceForm] = useState({ serviceId: '', customerId: '', description: '' })
  const [categoryForm, setCategoryForm] = useState({ id: '', name: '', description: '' })
  const [catalogueForm, setCatalogueForm] = useState({ id: '', categoryId: '', name: '', description: '', price: '', labour: '' })
  const [paymentForm, setPaymentForm] = useState({ amount: '', method: 'cash' as JobPayment['method'], reference: '', phone: '' })
  const [reversalForm, setReversalForm] = useState({ paymentId: '', amount: '', refundMethod: 'cash' as JobPayment['method'], reason: '' })
  const [printMode, setPrintMode] = useState<'' | 'job' | 'payment' | 'collection' | 'report'>('')
  const [printPayment, setPrintPayment] = useState<{ jobNumber: string; customerName: string; payment: JobPayment } | null>(null)
  const [printCollection, setPrintCollection] = useState<{ jobNumber: string; customerName: string; serviceName: string } | null>(null)
  const [historyCustomerId, setHistoryCustomerId] = useState('')
  const today = localDateValue(new Date())
  const [startDate, setStartDate] = useState(today)
  const [endDate, setEndDate] = useState(today)
  const [reportPeriod, setReportPeriod] = useState<ReportPeriod | 'custom'>('daily')
  const [newCustomerTarget, setNewCustomerTarget] = useState<'' | 'repair' | 'service'>('')
  const [newCustomerForm, setNewCustomerForm] = useState({ name: '', phone: '', email: '' })
  const [selectedServiceForEdit, setSelectedServiceForEdit] = useState('')

  const canManage = user.role === 'owner' || user.role === 'manager'
  const canCollect = canManage || user.role === 'cashier'
  const activeProducts = useMemo(() => products.filter((product) => product.active), [products])
  const selectedRepair = selectedRepairDetail?.id === selectedRepairId ? selectedRepairDetail : null
  const selectedService = selectedServiceDetail?.id === selectedServiceId ? selectedServiceDetail : null

  const reload = useCallback(async () => {
    const tasks: Promise<unknown>[] = [
      api.getServices(mode === 'serviceCatalog'),
      api.getServiceCategories(mode === 'serviceCatalog'),
    ]
    if (mode === 'repairs') tasks.push(api.getRepairJobs(repairSearch))
    if (mode === 'serviceJobs' || mode === 'quickServices') tasks.push(api.getServiceJobs(serviceSearch))
    if (mode !== 'jobReports') tasks.push(api.getCustomers())
    if ((user.role === 'owner' || user.role === 'manager') && (mode === 'repairs' || mode === 'serviceJobs')) {
      tasks.push(api.getRepairTechnicians())
    }
    const values = await Promise.all(tasks)
    let index = 0
    setServices(values[index++] as ServiceRecord[])
    setCategories(values[index++] as ServiceCategory[])
    if (mode === 'repairs') setRepairJobs(values[index++] as RepairJobRecord[])
    if (mode === 'serviceJobs' || mode === 'quickServices') setServiceJobs(values[index++] as ServiceJobRecord[])
    if (mode !== 'jobReports') setCustomers(values[index++] as Array<Record<string, unknown>>)
    if ((user.role === 'owner' || user.role === 'manager') && (mode === 'repairs' || mode === 'serviceJobs')) {
      setTechnicians(values[index] as Array<{ id: string; name: string; phone: string }>)
    }
  }, [mode, repairSearch, serviceSearch, user.role])

  useEffect(() => {
    setError('')
    void reload().catch((loadError) => setError(loadError instanceof Error ? loadError.message : 'Unable to load repair and service records.'))
  }, [reload])

  useEffect(() => {
    let cancelled = false
    const jobIsVisible = repairJobs.some((job) => job.id === selectedRepairId)
    if (mode !== 'repairs' || !selectedRepairId || !jobIsVisible) {
      setSelectedRepairDetail(null)
      return () => { cancelled = true }
    }
    setSelectedRepairDetail(null)
    void api.getRepairJob(selectedRepairId).then((job) => {
      if (cancelled) return
      if (!job) throw new Error('The selected repair job could not be found.')
      setSelectedRepairDetail(job)
    }).catch((loadError: unknown) => {
      if (!cancelled) setError(loadError instanceof Error ? loadError.message : 'Unable to load repair details.')
    })
    return () => { cancelled = true }
  }, [mode, repairJobs, selectedRepairId])

  useEffect(() => {
    let cancelled = false
    const jobIsVisible = serviceJobs.some((job) => job.id === selectedServiceId)
    if (!['serviceJobs', 'quickServices'].includes(mode) || !selectedServiceId || !jobIsVisible) {
      setSelectedServiceDetail(null)
      return () => { cancelled = true }
    }
    setSelectedServiceDetail(null)
    void api.getServiceJob(selectedServiceId).then((job) => {
      if (cancelled) return
      if (!job) throw new Error('The selected service job could not be found.')
      setSelectedServiceDetail(job)
    }).catch((loadError: unknown) => {
      if (!cancelled) setError(loadError instanceof Error ? loadError.message : 'Unable to load service details.')
    })
    return () => { cancelled = true }
  }, [mode, selectedServiceId, serviceJobs])

  useEffect(() => {
    const finishPrint = () => {
      setPrintMode('')
      setPrintPayment(null)
      setPrintCollection(null)
    }
    window.addEventListener('afterprint', finishPrint)
    return () => window.removeEventListener('afterprint', finishPrint)
  }, [])

  async function runAction(action: () => Promise<unknown>, successMessage: string | ((result: unknown) => string)) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await action()
      await reload()
      setNotice(typeof successMessage === 'function' ? successMessage(result) : successMessage)
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'The requested operation could not be completed.')
    } finally {
      setBusy(false)
    }
  }

  async function createRepair(event: React.FormEvent) {
    event.preventDefault()
    const estimate = repairForm.estimated ? cents(repairForm.estimated) : 0
    const labour = repairForm.labour ? cents(repairForm.labour) : 0
    if (estimate === null || labour === null) {
      setError('Enter valid KES values for the estimate and labour charge.')
      return
    }
    await runAction(async () => {
      const job = await api.createRepairJob({
        customerId: repairForm.customerId,
        deviceType: repairForm.deviceType,
        brand: repairForm.brand,
        model: repairForm.model,
        imei: repairForm.imei,
        serialNumber: repairForm.serialNumber,
        reportedProblem: repairForm.reportedProblem,
        physicalCondition: repairForm.physicalCondition,
        accessoriesReceived: repairForm.accessoriesReceived,
        estimatedRepairCostCents: estimate,
        labourChargeCents: labour,
      })
      setSelectedRepairId(job.id)
      setSelectedRepairDetail(job)
      setRepairForm({
        customerId: '', deviceType: '', brand: '', model: '', imei: '', serialNumber: '',
        reportedProblem: '', physicalCondition: '', accessoriesReceived: '', estimated: '', labour: '',
      })
    }, 'Repair job received and saved.')
  }

  async function changeRepairStatus(job: RepairJobRecord, status: RepairStatus) {
    if (status === 'IN_REPAIR' && !customerApproved && !job.customerApproved) {
      setError('Record the customer approval before starting repair work.')
      return
    }
    const days = Number(warrantyDays)
    await runAction(async () => {
      const updated = await api.transitionRepairJob({
        jobId: job.id,
        status,
        customerApproved: status === 'IN_REPAIR' ? customerApproved : undefined,
        approvalNotes,
        completionNotes,
        collectionName,
        warrantyDays: status === 'COMPLETED' && Number.isSafeInteger(days) ? days : undefined,
      })
      setSelectedRepairId(updated.id)
      setCustomerApproved(false)
      setCompletionNotes('')
    }, `Repair ${job.jobNumber} moved to ${status.replace(/_/g, ' ').toLowerCase()}.`)
  }

  async function recordPayment(jobType: 'repair' | 'service', job: RepairJobRecord | ServiceJobRecord) {
    const amountCents = cents(paymentForm.amount)
    if (amountCents === null || amountCents <= 0) {
      setError('Enter a valid payment amount in KES.')
      return
    }
    if (paymentForm.method === 'mpesa' && !paymentForm.phone.trim()) {
      setError('Enter the customer phone number to initiate the M-Pesa prompt.')
      return
    }
    await runAction(async () => {
      const payments = await api.recordJobPayment({
        ...(jobType === 'repair' ? { repairJobId: job.id } : { serviceJobId: job.id }),
        method: paymentForm.method,
        amountCents,
        reference: paymentForm.method === 'mpesa' ? undefined : paymentForm.reference || undefined,
      })
      if (paymentForm.method === 'mpesa') {
        const payment = payments[0]
        if (!payment) throw new Error('The pending M-Pesa payment record could not be created.')
        const initiated = await api.initiateJobMpesa({ paymentId: payment.id, amountCents, phone: paymentForm.phone })
        setPaymentForm({ amount: '', method: 'cash', reference: '', phone: '' })
        return initiated
      }
      setPaymentForm({ amount: '', method: 'cash', reference: '', phone: '' })
    }, (result) => {
      if (result && typeof result === 'object' && 'checkoutRequestId' in result) {
        return `M-Pesa prompt sent for ${job.jobNumber}. Verify the result before treating it as paid (${String(result.checkoutRequestId)}).`
      }
      return `Payment recorded for ${job.jobNumber}.`
    })
  }

  async function createTrackedService(event: React.FormEvent) {
    event.preventDefault()
    await runAction(async () => {
      const job = await api.createServiceJob({
        serviceId: serviceForm.serviceId,
        customerId: serviceForm.customerId || undefined,
        description: serviceForm.description,
      })
      setSelectedServiceId(job.id)
      setSelectedServiceDetail(job)
      setServiceForm({ serviceId: '', customerId: '', description: '' })
    }, 'Service job created.')
  }

  async function createServiceCustomer(event: React.FormEvent) {
    event.preventDefault()
    const target = newCustomerTarget
    if (!target) return
    await runAction(async () => {
      const customer = await api.saveCustomer({
        name: newCustomerForm.name,
        phone: newCustomerForm.phone,
        email: newCustomerForm.email,
      })
      const customerId = String(customer.id || '')
      if (!customerId) throw new Error('The customer record was saved but no customer ID was returned.')
      if (target === 'repair') setRepairForm((current) => ({ ...current, customerId }))
      else setServiceForm((current) => ({ ...current, customerId }))
      setNewCustomerForm({ name: '', phone: '', email: '' })
      setNewCustomerTarget('')
    }, 'Customer saved and selected.')
  }

  async function createQuickService(event: React.FormEvent) {
    event.preventDefault()
    await runAction(async () => {
      const job = await api.createQuickService({
        serviceId: serviceForm.serviceId,
        customerId: serviceForm.customerId || undefined,
      })
      setSelectedServiceId(job.id)
      setSelectedServiceDetail(job)
      setServiceForm({ serviceId: '', customerId: '', description: '' })
      setNotice(`Quick service ${job.jobNumber} completed. Record its payment below.`)
    }, 'Quick service completed.')
  }

  async function saveCategory(event: React.FormEvent) {
    event.preventDefault()
    await runAction(async () => {
      await api.saveServiceCategory({
        id: categoryForm.id || undefined,
        name: categoryForm.name,
        description: categoryForm.description,
      })
      setCategoryForm({ id: '', name: '', description: '' })
    }, 'Service category saved.')
  }

  async function saveCatalogueService(event: React.FormEvent) {
    event.preventDefault()
    const price = cents(catalogueForm.price)
    const labour = catalogueForm.labour ? cents(catalogueForm.labour) : 0
    if (price === null || labour === null) {
      setError('Enter valid KES amounts for service price and labour cost.')
      return
    }
    await runAction(async () => {
      await api.saveService({
        id: catalogueForm.id || undefined,
        categoryId: catalogueForm.categoryId || null,
        name: catalogueForm.name,
        description: catalogueForm.description,
        defaultPriceCents: price,
        labourCostCents: labour,
      })
      setCatalogueForm({ id: '', categoryId: '', name: '', description: '', price: '', labour: '' })
      setSelectedServiceForEdit('')
    }, 'Service catalogue entry saved.')
  }

  async function openCustomerHistory() {
    if (!historyCustomerId) {
      setError('Choose a customer to view their history.')
      return
    }
    setError('')
    try {
      setCustomerHistory(await api.getCustomerHistory(historyCustomerId))
    } catch (historyError) {
      setError(historyError instanceof Error ? historyError.message : 'Unable to load customer history.')
    }
  }

  async function fetchReport(from: string, to: string) {
    setError('')
    try {
      setReport(await api.getRepairServiceReport(from, to))
    } catch (reportError) {
      setError(reportError instanceof Error ? reportError.message : 'Unable to load the repair and service report.')
    }
  }

  function loadReport(event: React.FormEvent) {
    event.preventDefault()
    void fetchReport(startDate, endDate)
  }

  function selectReportPeriod(period: ReportPeriod) {
    const dates = reportPeriodBounds(period)
    setReportPeriod(period)
    setStartDate(dates.startDate)
    setEndDate(dates.endDate)
    void fetchReport(dates.startDate, dates.endDate)
  }

  function printReport() {
    setPrintMode('report')
    window.setTimeout(() => window.print(), 50)
  }

  async function saveReportPdf() {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api.saveRepairServiceReportPdf({ startDate, endDate })
      if (!result.canceled && result.filePath) setNotice(`Report saved as PDF: ${result.filePath}`)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Unable to save the report as PDF.')
    } finally {
      setBusy(false)
    }
  }

  async function verifyPayment(paymentId: string) {
    await runAction(() => api.queryJobMpesa(paymentId), (result) => {
      const outcome = result as { status: string; resultDescription: string }
      return `Daraja status for this payment: ${outcome.status}${outcome.resultDescription ? ` — ${outcome.resultDescription}` : ''}.`
    })
  }

  async function reversePayment(event: React.FormEvent) {
    event.preventDefault()
    const amountCents = cents(reversalForm.amount)
    if (!reversalForm.paymentId || amountCents === null || amountCents <= 0) {
      setError('Choose a completed payment and enter a valid reversal amount.')
      return
    }
    await runAction(async () => {
      await api.reverseJobPayment({ paymentId: reversalForm.paymentId, amountCents, refundMethod: reversalForm.refundMethod, reason: reversalForm.reason })
      setReversalForm({ paymentId: '', amount: '', refundMethod: 'cash', reason: '' })
    }, 'Authorized payment reversal recorded.')
  }

  async function completeReversal(reversalId: string) {
    await runAction(() => api.completeJobPaymentReversal(reversalId), 'Refund marked as completed.')
  }

  async function submitPart(event: React.FormEvent) {
    event.preventDefault()
    if (!selectedRepair) return
    const quantity = Number(partForm.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setError('Enter a valid part quantity.')
      return
    }
    await runAction(async () => {
      await api.addRepairPart({ jobId: selectedRepair.id, productId: partForm.productId, quantity })
      setPartForm({ productId: '', quantity: '1' })
      setSelectedRepairId(selectedRepair.id)
    }, 'Part reserved on the repair job.')
  }

  async function updateRepairPart(partId: string, status: 'issued' | 'consumed' | 'returned') {
    await runAction(() => api.updateRepairPartStatus({ partId, status }), `Part ${status}.`)
  }

  async function updateServiceStatus(job: ServiceJobRecord, status: ServiceJobStatus) {
    if (status === 'IN_PROGRESS' && !customerApproved) {
      setError('Record customer approval before starting the service.')
      return
    }
    await runAction(async () => {
      const updated = await api.transitionServiceJob({
        jobId: job.id,
        status,
        customerApproved: status === 'IN_PROGRESS' ? customerApproved : undefined,
        completionNotes,
      })
      setSelectedServiceId(updated.id)
      setCustomerApproved(false)
    }, `Service ${job.jobNumber} moved to ${status.replace(/_/g, ' ').toLowerCase()}.`)
  }

  function printJob(job: RepairJobRecord) {
    setSelectedRepairId(job.id)
    setPrintMode('job')
    window.setTimeout(() => window.print(), 50)
  }

  function printPaymentReceipt(jobNumber: string, customerName: string, payment: JobPayment) {
    setPrintPayment({ jobNumber, customerName, payment })
    setPrintMode('payment')
    window.setTimeout(() => window.print(), 50)
  }

  function printCollectionAcknowledgement(jobNumber: string, customerName: string, serviceName = '') {
    setPrintCollection({ jobNumber, customerName, serviceName })
    setPrintMode('collection')
    window.setTimeout(() => window.print(), 50)
  }

  function editService(service: ServiceRecord) {
    setSelectedServiceForEdit(service.id)
    setCatalogueForm({
      id: service.id,
      categoryId: service.categoryId || '',
      name: service.name,
      description: service.description,
      price: (service.defaultPriceCents / 100).toFixed(2),
      labour: (service.labourCostCents / 100).toFixed(2),
    })
  }

  function customerOptions() {
    return customers.filter((customer) => customer.active === true || customer.active === 1).map((customer) => {
      const id = String(customer.id || '')
      const name = String(customer.name || 'Customer')
      const phone = String(customer.phone || '')
      return <option value={id} key={id}>{name}{phone ? ` · ${phone}` : ''}</option>
    })
  }

  function serviceOptions() {
    const groups = new Map<string, ServiceRecord[]>()
    for (const service of services) {
      const group = service.categoryName || 'Other services'
      groups.set(group, [...(groups.get(group) || []), service])
    }
    return Array.from(groups.entries()).map(([group, entries]) => (
      <optgroup label={group} key={group}>
        {entries.map((service) => <option key={service.id} value={service.id}>{service.name} · {money(service.defaultPriceCents)}</option>)}
      </optgroup>
    ))
  }

  function customerCaptureForm(target: 'repair' | 'service') {
    if (newCustomerTarget !== target) return null
    return <form className="product-form repair-form-grid customer-capture-form" onSubmit={(event) => void createServiceCustomer(event)}>
      <label>Customer name<input required maxLength={120} value={newCustomerForm.name} onChange={(event) => setNewCustomerForm({ ...newCustomerForm, name: event.target.value })} /></label>
      <label>Phone<input inputMode="tel" placeholder="254712345678" value={newCustomerForm.phone} onChange={(event) => setNewCustomerForm({ ...newCustomerForm, phone: event.target.value })} /></label>
      <label>Email<input type="email" value={newCustomerForm.email} onChange={(event) => setNewCustomerForm({ ...newCustomerForm, email: event.target.value })} /></label>
      <button className="button primary" disabled={busy}>Save and select customer</button>
    </form>
  }

  const heading = {
    repairs: 'Repair Centre',
    serviceJobs: 'Technical service jobs',
    quickServices: 'Quick services',
    serviceCatalog: 'Service catalogue',
    customerHistory: 'Customer service history',
    jobReports: 'Repair & service reports',
  }[mode]

  return (
    <section className={`stack repair-service-page${printMode ? ` print-${printMode}` : ''}`}>
      {printPayment && <section className="printable-document printable-payment"><div className="brand-mark small">A</div><h1>ABBAH SHOP</h1><h2>Payment receipt</h2><p>Job: {printPayment.jobNumber}</p><p>Customer: {printPayment.customerName}</p><p>Method: {printPayment.payment.method.toUpperCase()}</p><p>Reference: {printPayment.payment.reference || '—'}</p><p>Payment status: {printPayment.payment.status}</p><p>Amount received: <strong>{money(printPayment.payment.amountCents)}</strong></p><p>Recorded: {new Date(printPayment.payment.createdAt).toLocaleString()}</p></section>}
      {printCollection && <section className="printable-document printable-collection"><div className="brand-mark small">A</div><h1>ABBAH SHOP</h1><h2>Collection acknowledgement</h2><p>Job: {printCollection.jobNumber}</p>{printCollection.serviceName && <p>Service: {printCollection.serviceName}</p>}<p>Customer: {printCollection.customerName}</p><p>Collected: {new Date().toLocaleString()}</p><p>Outstanding balance: <strong>{money(0)}</strong></p><p>Customer signature: ______________________________</p></section>}
      <section className="panel">
        <div className="panel-heading">
          <div><p className="eyebrow">ABBAH SHOP · LOCAL WORKSPACE</p><h1>{heading}</h1><p className="muted">Jobs, payments, stock movements and customer history are stored in this computer's local database.</p></div>
          {mode === 'repairs' && selectedRepair && <button className="button secondary" type="button" onClick={() => printJob(selectedRepair)}>Print selected job</button>}
        </div>
        {error && <div className="alert danger" role="alert">{error}</div>}
        {notice && <div className="alert success" role="status">{notice}</div>}
      </section>

      {mode === 'repairs' && (
        <>
          <section className="panel">
            <div className="panel-heading"><div><h2>Receive a device</h2><p className="muted">Record condition and accessories before diagnosis.</p></div></div>
            <form className="product-form repair-form-grid" onSubmit={(event) => void createRepair(event)}>
              <label>Customer<select required value={repairForm.customerId} onChange={(event) => setRepairForm({ ...repairForm, customerId: event.target.value })}><option value="">Select customer</option>{customerOptions()}</select></label>
              <button className="button secondary" type="button" onClick={() => setNewCustomerTarget((target) => target === 'repair' ? '' : 'repair')}>{newCustomerTarget === 'repair' ? 'Cancel new customer' : 'Add new customer'}</button>
              <label>Device type<input required maxLength={80} value={repairForm.deviceType} onChange={(event) => setRepairForm({ ...repairForm, deviceType: event.target.value })} /></label>
              <label>Brand<input value={repairForm.brand} onChange={(event) => setRepairForm({ ...repairForm, brand: event.target.value })} /></label>
              <label>Model<input value={repairForm.model} onChange={(event) => setRepairForm({ ...repairForm, model: event.target.value })} /></label>
              <label>IMEI<input value={repairForm.imei} onChange={(event) => setRepairForm({ ...repairForm, imei: event.target.value })} /></label>
              <label>Serial number<input value={repairForm.serialNumber} onChange={(event) => setRepairForm({ ...repairForm, serialNumber: event.target.value })} /></label>
              <label>Reported problem<textarea required rows={2} value={repairForm.reportedProblem} onChange={(event) => setRepairForm({ ...repairForm, reportedProblem: event.target.value })} /></label>
              <label>Physical condition<textarea rows={2} value={repairForm.physicalCondition} onChange={(event) => setRepairForm({ ...repairForm, physicalCondition: event.target.value })} /></label>
              <label>Accessories received<input value={repairForm.accessoriesReceived} onChange={(event) => setRepairForm({ ...repairForm, accessoriesReceived: event.target.value })} /></label>
              <label>Estimate (KES)<input inputMode="decimal" value={repairForm.estimated} onChange={(event) => setRepairForm({ ...repairForm, estimated: event.target.value })} /></label>
              <label>Labour charge (KES)<input inputMode="decimal" value={repairForm.labour} onChange={(event) => setRepairForm({ ...repairForm, labour: event.target.value })} /></label>
              <div className="form-actions"><button className="button primary" disabled={busy}>Receive repair</button></div>
            </form>
            {customerCaptureForm('repair')}
          </section>

          <section className="panel">
            <div className="panel-heading"><div><h2>Repair jobs</h2><p className="muted">{repairJobs.length} matching job(s). Technicians see only assigned work.</p></div><input className="repair-search" aria-label="Search repair jobs" placeholder="Search number, customer, device" value={repairSearch} onChange={(event) => setRepairSearch(event.target.value)} /></div>
            <div className="repair-job-list">{repairJobs.map((job) => (
              <button type="button" className={`repair-job-row${job.id === selectedRepairId ? ' selected' : ''}`} key={job.id} onClick={() => { setSelectedRepairId(job.id); setPaymentForm((current) => ({ ...current, amount: (job.balanceCents / 100).toFixed(2), phone: job.customerPhone || '' })) }}>
                <span><strong>{job.jobNumber}</strong><small>{job.customerName} · {job.deviceType} {job.brand} {job.model}</small></span>
                <span className="status-pill">{job.status.replace(/_/g, ' ')}</span>
                <span>{money(job.balanceCents)} due</span>
                <small>{job.technicianName || 'Unassigned'}</small>
              </button>
            ))}</div>
          </section>
          {selectedRepairId && repairJobs.some((job) => job.id === selectedRepairId) && !selectedRepair && <p className="muted">Loading repair details...</p>}
          {selectedRepair && <section className="panel repair-detail print-card">
            <div className="panel-heading"><div><p className="eyebrow">REPAIR CARD</p><h2>{selectedRepair.jobNumber}</h2><p>{selectedRepair.customerName} · {selectedRepair.customerPhone || 'No phone recorded'}</p></div><span className="status-pill">{selectedRepair.status.replace(/_/g, ' ')}</span></div>
            <div className="metric-grid"><div><strong>Device</strong><span>{[selectedRepair.brand, selectedRepair.model, selectedRepair.deviceType].filter(Boolean).join(' · ')}</span></div><div><strong>Reported problem</strong><span>{selectedRepair.reportedProblem}</span></div><div><strong>Estimate</strong><span>{money(selectedRepair.estimatedRepairCostCents)}</span></div><div><strong>Balance</strong><span>{money(selectedRepair.balanceCents)}</span></div></div>
            <p><strong>Condition at intake:</strong> {selectedRepair.physicalCondition || 'Not recorded'} · <strong>Accessories:</strong> {selectedRepair.accessoriesReceived || 'None recorded'}</p>
            <p><strong>Diagnosis:</strong> {selectedRepair.diagnosis || 'Pending diagnosis'}</p>
            {(user.role === 'owner' || user.role === 'manager') && <label>Assign technician<select value={selectedRepair.assignedTechnicianId || ''} onChange={(event) => {
              const next = event.target.value
              setTechnicianId(next)
              if (next) void runAction(() => api.assignRepairTechnician({ jobId: selectedRepair.id, technicianId: next }), 'Technician assigned.')
            }}><option value="">Unassigned</option>{technicians.map((technician) => <option key={technician.id} value={technician.id}>{technician.name}</option>)}</select></label>}
            {['UNDER_DIAGNOSIS', 'AWAITING_CUSTOMER_APPROVAL'].includes(selectedRepair.status) && <div className="product-form repair-form-grid">
              <label>Diagnosis<textarea rows={2} value={diagnosis || selectedRepair.diagnosis} onChange={(event) => setDiagnosis(event.target.value)} /></label>
              <label>Revised estimate (KES)<input inputMode="decimal" defaultValue={(selectedRepair.estimatedRepairCostCents / 100).toFixed(2)} onBlur={(event) => {
                const amount = cents(event.target.value)
                if (amount !== null) void runAction(() => api.updateRepairDiagnosis({ jobId: selectedRepair.id, diagnosis: diagnosis || selectedRepair.diagnosis, estimatedRepairCostCents: amount }), 'Diagnosis and estimate saved.')
              }} /></label>
              {selectedRepair.status === 'AWAITING_CUSTOMER_APPROVAL' && <label className="checkbox-field"><input type="checkbox" checked={customerApproved} onChange={(event) => setCustomerApproved(event.target.checked)} /> Customer approval received</label>}
              <label>Approval notes<input value={approvalNotes} onChange={(event) => setApprovalNotes(event.target.value)} /></label>
            </div>}
            {selectedRepair.status === 'IN_REPAIR' && <label>Completion notes<textarea rows={2} value={completionNotes} onChange={(event) => setCompletionNotes(event.target.value)} /></label>}
            {selectedRepair.status === 'IN_REPAIR' && <label>Warranty days<input type="number" min="0" max="3650" value={warrantyDays} onChange={(event) => setWarrantyDays(event.target.value)} /></label>}
            {selectedRepair.status === 'READY_FOR_COLLECTION' && <label>Collected by<input value={collectionName} onChange={(event) => setCollectionName(event.target.value)} /></label>}
            {repairNextStatus[selectedRepair.status] && <button className="button primary" type="button" disabled={busy} onClick={() => void changeRepairStatus(selectedRepair, repairNextStatus[selectedRepair.status] as RepairStatus)}>
              {selectedRepair.status === 'AWAITING_CUSTOMER_APPROVAL' ? 'Approve & start repair' : selectedRepair.status === 'READY_FOR_COLLECTION' ? 'Record collection' : `Move to ${repairNextStatus[selectedRepair.status]?.replace(/_/g, ' ')}`}
            </button>}
            {selectedRepair.status === 'RECEIVED' && <button className="button secondary" type="button" disabled={busy} onClick={() => void changeRepairStatus(selectedRepair, 'CANCELLED')}>Cancel job</button>}
            <h3>Parts</h3>
            {selectedRepair.parts.map((part) => <div className="repair-part-row" key={part.id}><span>{part.productName} · {part.quantity} · {money(part.unitPriceCents)} · {part.status}</span>
              {part.status === 'reserved' && <button className="button secondary" type="button" onClick={() => void updateRepairPart(part.id, 'issued')}>Issue from stock</button>}
              {part.status === 'issued' && <><button className="button secondary" type="button" onClick={() => void updateRepairPart(part.id, 'consumed')}>Mark consumed</button><button className="button secondary" type="button" onClick={() => void updateRepairPart(part.id, 'returned')}>Return to stock</button></>}
            </div>)}
            {(canManage || (user.role === 'technician' && selectedRepair.assignedTechnicianId === user.id)) && !['COMPLETED', 'READY_FOR_COLLECTION', 'COLLECTED', 'CANCELLED'].includes(selectedRepair.status) && <form className="product-form repair-form-grid" onSubmit={(event) => void submitPart(event)}>
              <label>Inventory part<select required value={partForm.productId} onChange={(event) => setPartForm({ ...partForm, productId: event.target.value })}><option value="">Select product</option>{activeProducts.map((product) => <option key={product.id} value={product.id}>{product.name} · stock {product.stock}</option>)}</select></label>
              <label>Quantity<input required type="number" min="0.001" step="any" value={partForm.quantity} onChange={(event) => setPartForm({ ...partForm, quantity: event.target.value })} /></label>
              <button className="button secondary" disabled={busy}>Reserve part</button>
            </form>}
            <h3>Payments</h3>
            <JobPaymentList payments={selectedRepair.payments} onVerify={verifyPayment} onPrint={(payment) => printPaymentReceipt(selectedRepair.jobNumber, selectedRepair.customerName, payment)} onCompleteReversal={user.role === 'owner' ? completeReversal : undefined} />
            {selectedRepair.status === 'COLLECTED' && <button className="button secondary" type="button" onClick={() => printCollectionAcknowledgement(selectedRepair.jobNumber, selectedRepair.customerName)}>Print collection acknowledgement</button>}
            {canCollect && selectedRepair.balanceCents > 0 && <PaymentForm form={paymentForm} setForm={setPaymentForm} disabled={busy} onSubmit={() => void recordPayment('repair', selectedRepair)} />}
            {user.role === 'owner' && <ReversalForm payments={selectedRepair.payments} form={reversalForm} setForm={setReversalForm} onSubmit={reversePayment} />}
            {selectedRepair.warrantyUntil && <p><strong>Warranty until:</strong> {selectedRepair.warrantyUntil}</p>}
            <h3>Status history</h3>
            <ol className="repair-history-list">{selectedRepair.statusHistory.map((entry, index) => <li key={`${entry.createdAt}-${index}`}><strong>{entry.newStatus.replace(/_/g, ' ')}</strong> · {entry.changedBy} · {new Date(entry.createdAt).toLocaleString()} {entry.notes}</li>)}</ol>
          </section>}
        </>
      )}

      {(mode === 'serviceJobs' || mode === 'quickServices') && (
        <>
          {mode === 'serviceJobs' && <section className="panel service-intake-panel">
            <div className="panel-heading"><div><p className="eyebrow">SERVICE INTAKE</p><h2>Create a tracked service job</h2><p className="muted">Choose a service and customer; technicians automatically receive their own job assignment.</p></div></div>
            <form className="product-form repair-form-grid" onSubmit={(event) => void createTrackedService(event)}>
              <label>Service<select required value={serviceForm.serviceId} onChange={(event) => setServiceForm({ ...serviceForm, serviceId: event.target.value })}><option value="">Select service</option>{serviceOptions()}</select></label>
              <label>Customer<select value={serviceForm.customerId} onChange={(event) => setServiceForm({ ...serviceForm, customerId: event.target.value })}><option value="">Walk-in customer</option>{customerOptions()}</select></label>
              <button className="button secondary" type="button" onClick={() => setNewCustomerTarget((target) => target === 'service' ? '' : 'service')}>{newCustomerTarget === 'service' ? 'Cancel new customer' : 'Add new customer'}</button>
              <label>Work details<textarea rows={2} value={serviceForm.description} onChange={(event) => setServiceForm({ ...serviceForm, description: event.target.value })} /></label>
              <button className="button primary" disabled={busy}>Create service job</button>
            </form>
            {customerCaptureForm('service')}
            {services.length === 0 && <p className="alert info service-catalog-empty">No active services are available yet. Ask the owner to add service offerings in Service catalogue; they will appear in this selector automatically.</p>}
          </section>}
          {mode === 'quickServices' && <section className="panel">
            <h2>Complete and bill a quick service</h2>
            <form className="product-form repair-form-grid" onSubmit={(event) => void createQuickService(event)}>
              <label>Service<select required value={serviceForm.serviceId} onChange={(event) => setServiceForm({ ...serviceForm, serviceId: event.target.value })}><option value="">Select service</option>{serviceOptions()}</select></label>
              <label>Customer<select value={serviceForm.customerId} onChange={(event) => setServiceForm({ ...serviceForm, customerId: event.target.value })}><option value="">Walk-in customer</option>{customerOptions()}</select></label>
              <button className="button secondary" type="button" onClick={() => setNewCustomerTarget((target) => target === 'service' ? '' : 'service')}>{newCustomerTarget === 'service' ? 'Cancel new customer' : 'Add new customer'}</button>
              <button className="button primary" disabled={busy}>Complete quick service</button>
            </form>
            {customerCaptureForm('service')}
            {services.length === 0 && <p className="alert info service-catalog-empty">No active services are available yet. Ask the owner to add service offerings in Service catalogue; they will appear in this selector automatically.</p>}
          </section>}
          <section className="panel">
            <div className="panel-heading"><div><h2>Service jobs</h2><p className="muted">{serviceJobs.length} matching service(s).</p></div><input className="repair-search" placeholder="Search service jobs" value={serviceSearch} onChange={(event) => setServiceSearch(event.target.value)} /></div>
            <div className="repair-job-list">{serviceJobs.map((job) => <button type="button" className={`repair-job-row${job.id === selectedServiceId ? ' selected' : ''}`} key={job.id} onClick={() => { setSelectedServiceId(job.id); setPaymentForm((current) => ({ ...current, amount: (job.balanceCents / 100).toFixed(2), phone: job.customerPhone || '' })) }}>
              <span><strong>{job.jobNumber}</strong><small>{job.serviceName} · {job.customerName || 'Walk-in'}</small></span><span className="status-pill">{job.status.replace(/_/g, ' ')}</span><span>{money(job.balanceCents)} due</span><small>{job.technicianName || 'Unassigned'}</small>
            </button>)}</div>
          </section>
          {selectedServiceId && serviceJobs.some((job) => job.id === selectedServiceId) && !selectedService && <p className="muted">Loading service details...</p>}
          {selectedService && <section className="panel">
            <div className="panel-heading"><div><p className="eyebrow">SERVICE RECORD</p><h2>{selectedService.jobNumber} · {selectedService.serviceName}</h2><p>{selectedService.customerName || 'Walk-in'} · {selectedService.description || 'No work notes'}</p></div><span className="status-pill">{selectedService.status.replace(/_/g, ' ')}</span></div>
            <div className="metric-grid"><div><strong>Charge</strong><span>{money(selectedService.amountCents)}</span></div><div><strong>Collected</strong><span>{money(selectedService.paidCents)}</span></div><div><strong>Balance</strong><span>{money(selectedService.balanceCents)}</span></div><div><strong>Technician</strong><span>{selectedService.technicianName || 'Unassigned'}</span></div></div>
            {canManage && <label>Assign technician<select value={selectedService.assignedTechnicianId || ''} onChange={(event) => {
              if (event.target.value) void runAction(() => api.assignServiceTechnician({ jobId: selectedService.id, technicianId: event.target.value }), 'Technician assigned.')
            }}><option value="">Unassigned</option>{technicians.map((technician) => <option key={technician.id} value={technician.id}>{technician.name}</option>)}</select></label>}
            {selectedService.status === 'AWAITING_CUSTOMER_APPROVAL' && <label className="checkbox-field"><input type="checkbox" checked={customerApproved} onChange={(event) => setCustomerApproved(event.target.checked)} /> Customer approval received</label>}
            {selectedService.status === 'IN_PROGRESS' && <label>Completion notes<textarea rows={2} value={completionNotes} onChange={(event) => setCompletionNotes(event.target.value)} /></label>}
            {serviceNextStatus[selectedService.status] && <button className="button primary" disabled={busy} type="button" onClick={() => void updateServiceStatus(selectedService, serviceNextStatus[selectedService.status] as ServiceJobStatus)}>
              {selectedService.status === 'AWAITING_CUSTOMER_APPROVAL' ? 'Approve & start service' : selectedService.status === 'READY_FOR_COLLECTION' ? 'Record collection' : `Move to ${serviceNextStatus[selectedService.status]?.replace(/_/g, ' ')}`}
            </button>}
            {selectedService.balanceCents > 0 && canCollect && <PaymentForm form={paymentForm} setForm={setPaymentForm} disabled={busy} onSubmit={() => void recordPayment('service', selectedService)} />}
            <JobPaymentList payments={selectedService.payments} onVerify={verifyPayment} onPrint={(payment) => printPaymentReceipt(selectedService.jobNumber, selectedService.customerName || 'Walk-in customer', payment)} onCompleteReversal={user.role === 'owner' ? completeReversal : undefined} />
            {selectedService.status === 'COLLECTED' && <button className="button secondary" type="button" onClick={() => printCollectionAcknowledgement(selectedService.jobNumber, selectedService.customerName || 'Walk-in customer', selectedService.serviceName)}>Print collection acknowledgement</button>}
            {user.role === 'owner' && <ReversalForm payments={selectedService.payments} form={reversalForm} setForm={setReversalForm} onSubmit={reversePayment} />}
            <h3>Status history</h3><ol className="repair-history-list">{selectedService.statusHistory.map((entry, index) => <li key={`${entry.createdAt}-${index}`}><strong>{entry.newStatus.replace(/_/g, ' ')}</strong> · {entry.changedBy} · {new Date(entry.createdAt).toLocaleString()} {entry.notes}</li>)}</ol>
          </section>}
        </>
      )}

      {mode === 'serviceCatalog' && user.role === 'owner' && (
        <>
          <section className="panel"><div className="panel-heading"><div><h2>Service categories</h2><p className="muted">Inactive categories remain in historical jobs.</p></div></div>
            <form className="product-form repair-form-grid" onSubmit={(event) => void saveCategory(event)}>
              <label>Category name<input required value={categoryForm.name} onChange={(event) => setCategoryForm({ ...categoryForm, name: event.target.value })} /></label>
              <label>Description<input value={categoryForm.description} onChange={(event) => setCategoryForm({ ...categoryForm, description: event.target.value })} /></label>
              <button className="button primary" disabled={busy}>{categoryForm.id ? 'Update category' : 'Save category'}</button>
            </form>
            {categories.map((category) => <div className="repair-part-row" key={category.id}><span>{category.name} · {category.description || 'No description'} · {category.active ? 'Active' : 'Inactive'}</span>
              <button className="button secondary" type="button" onClick={() => setCategoryForm({ id: category.id, name: category.name, description: category.description })}>Edit</button>
              <button className="button secondary" type="button" onClick={() => void runAction(() => api.setServiceCategoryActive(category.id, !category.active), 'Category status updated.')}>{category.active ? 'Deactivate' : 'Activate'}</button>
            </div>)}
          </section>
          <section className="panel"><h2>{selectedServiceForEdit ? 'Edit service' : 'Add service'}</h2>
            <form className="product-form repair-form-grid" onSubmit={(event) => void saveCatalogueService(event)}>
              <label>Category<select value={catalogueForm.categoryId} onChange={(event) => setCatalogueForm({ ...catalogueForm, categoryId: event.target.value })}><option value="">Uncategorized</option>{categories.filter((category) => category.active).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>
              <label>Service name<input required value={catalogueForm.name} onChange={(event) => setCatalogueForm({ ...catalogueForm, name: event.target.value })} /></label>
              <label>Description<input value={catalogueForm.description} onChange={(event) => setCatalogueForm({ ...catalogueForm, description: event.target.value })} /></label>
              <label>Default price (KES)<input required inputMode="decimal" value={catalogueForm.price} onChange={(event) => setCatalogueForm({ ...catalogueForm, price: event.target.value })} /></label>
              <label>Labour cost (KES)<input inputMode="decimal" value={catalogueForm.labour} onChange={(event) => setCatalogueForm({ ...catalogueForm, labour: event.target.value })} /></label>
              <button className="button primary" disabled={busy}>Save service</button>
            </form>
            <div className="table-wrap"><table><thead><tr><th>Service</th><th>Category</th><th>Price</th><th>Labour</th><th>Status</th><th></th></tr></thead><tbody>{services.map((service) => <tr key={service.id}><td>{service.name}<small>{service.description}</small></td><td>{service.categoryName || '—'}</td><td>{money(service.defaultPriceCents)}</td><td>{money(service.labourCostCents)}</td><td>{service.available ? 'Active' : 'Inactive'}</td><td><button className="button secondary" onClick={() => editService(service)}>Edit</button><button className="button secondary" onClick={() => void runAction(() => api.setServiceAvailable(service.id, !service.available), 'Service availability updated.')}>{service.available ? 'Deactivate' : 'Activate'}</button></td></tr>)}</tbody></table></div>
          </section>
        </>
      )}

      {mode === 'customerHistory' && (
        <section className="panel customer-history-workspace">
          <div className="panel-heading"><div><p className="eyebrow">CUSTOMER RELATIONSHIP</p><h2>Customer 360</h2><p className="muted">A unified view of retail activity, service jobs, payments, balances and warranties.</p></div></div>
          <div className="customer-history-selector"><label>Find a customer<select value={historyCustomerId} onChange={(event) => { setHistoryCustomerId(event.target.value); setCustomerHistory(null) }}><option value="">Select customer</option>{customerOptions()}</select></label><button className="button primary" type="button" onClick={() => void openCustomerHistory()}>View customer history</button></div>
          {customerHistory && <>
            <header className="customer-profile-card"><span className="customer-profile-mark">{customerHistory.customer.name.trim().charAt(0).toUpperCase()}</span><div><p className="eyebrow">CUSTOMER PROFILE</p><h3>{customerHistory.customer.name}</h3><p>{customerHistory.customer.phone || 'No phone'}{customerHistory.customer.email ? ` · ${customerHistory.customer.email}` : ''}</p>{customerHistory.customer.address && <small>{customerHistory.customer.address}</small>}</div><span className="customer-warranty-count">{customerHistory.activeWarranties.length} active {customerHistory.activeWarranties.length === 1 ? 'warranty' : 'warranties'}</span></header>
            <div className="metric-grid customer-history-metrics"><div><strong>Outstanding balance</strong><span>{money(customerHistory.outstandingBalanceCents)}</span><small>Includes retail credit, repairs and services</small></div><div><strong>Retail receipts</strong><span>{customerHistory.sales.length}</span><small>Recorded transactions</small></div><div><strong>Repair jobs</strong><span>{customerHistory.repairJobs.length}</span><small>All repair history</small></div><div><strong>Service jobs</strong><span>{customerHistory.serviceJobs.length}</span><small>Tracked and quick services</small></div></div>
            <section className="customer-history-section"><h3>Repair history</h3>{customerHistory.repairJobs.length ? <div className="table-wrap"><table><thead><tr><th>Job</th><th>Device</th><th>Status</th><th>Total</th><th>Balance</th><th>Warranty</th></tr></thead><tbody>{customerHistory.repairJobs.map((job) => <tr key={job.id}><td>{job.jobNumber}</td><td>{[job.brand, job.model, job.deviceType].filter(Boolean).join(' ')}</td><td><span className="status-pill">{job.status.replace(/_/g, ' ')}</span></td><td>{money(job.totalCents)}</td><td>{money(job.balanceCents)}</td><td>{job.warrantyUntil || '—'}</td></tr>)}</tbody></table></div> : <p className="muted">No repair jobs recorded for this customer.</p>}</section>
            <section className="customer-history-section"><h3>Service history</h3>{customerHistory.serviceJobs.length ? <div className="table-wrap"><table><thead><tr><th>Job</th><th>Service</th><th>Status</th><th>Total</th><th>Balance</th></tr></thead><tbody>{customerHistory.serviceJobs.map((job) => <tr key={job.id}><td>{job.jobNumber}</td><td>{job.serviceName}</td><td><span className="status-pill">{job.status.replace(/_/g, ' ')}</span></td><td>{money(job.totalCents)}</td><td>{money(job.balanceCents)}</td></tr>)}</tbody></table></div> : <p className="muted">No service jobs recorded for this customer.</p>}</section>
            <section className="customer-history-section"><h3>Retail receipts</h3>{customerHistory.sales.length ? <div className="table-wrap"><table><thead><tr><th>Receipt</th><th>Date</th><th>Total</th></tr></thead><tbody>{customerHistory.sales.map((sale) => <tr key={sale.id}><td>{sale.receiptNumber}</td><td>{new Date(sale.createdAt).toLocaleDateString()}</td><td>{money(sale.totalCents)}</td></tr>)}</tbody></table></div> : <p className="muted">No retail receipts recorded for this customer.</p>}</section>
            <section className="customer-history-section"><h3>Payment history</h3>{customerHistory.payments.length ? <div className="table-wrap"><table><thead><tr><th>Document</th><th>Date</th><th>Method</th><th>Status</th><th>Reference</th><th>Amount</th></tr></thead><tbody>{customerHistory.payments.map((payment) => <tr key={payment.id}><td>{payment.documentReference || '—'}</td><td>{new Date(payment.createdAt).toLocaleString()}</td><td>{payment.method}</td><td>{payment.status}</td><td>{payment.reference || '—'}</td><td>{money(payment.amountCents)}</td></tr>)}</tbody></table></div> : <p className="muted">No payments recorded for this customer.</p>}</section>
            {customerHistory.activeWarranties.length > 0 && <section className="customer-warranty-panel"><h3>Active warranties</h3>{customerHistory.activeWarranties.map((warranty) => <div key={warranty.jobNumber}><strong>{warranty.jobNumber}</strong><span>Valid until {warranty.warrantyUntil}</span></div>)}</section>}
          </>}
        </section>
      )}

      {mode === 'jobReports' && (
        <section className="panel report-workspace">
          <div className="panel-heading"><div><p className="eyebrow">OPERATIONS & FINANCE</p><h2>Repair & service reports</h2><p className="muted">Review completed work, payment activity and repair stock movements for any period.</p></div>
            {report && <div className="report-output-actions"><button className="button secondary" type="button" onClick={printReport}>Print report</button><button className="button primary" type="button" onClick={() => void saveReportPdf()} disabled={busy}>Save as PDF</button></div>}
          </div>
          <div className="report-period-controls" role="group" aria-label="Report period">
            {(['daily', 'weekly', 'monthly', 'yearly'] as ReportPeriod[]).map((period) => <button key={period} type="button" className={reportPeriod === period ? 'selected' : ''} onClick={() => selectReportPeriod(period)}>{period[0].toUpperCase() + period.slice(1)}</button>)}
          </div>
          <form className="report-date-controls" onSubmit={(event) => void loadReport(event)}>
            <label>From<input type="date" value={startDate} onChange={(event) => { setStartDate(event.target.value); setReportPeriod('custom') }} /></label>
            <label>To<input type="date" value={endDate} onChange={(event) => { setEndDate(event.target.value); setReportPeriod('custom') }} /></label>
            <button className="button primary">View report</button>
          </form>
          {report && <div className={`repair-report-printable${printMode === 'report' ? ' active' : ''}`}>
            <header className="repair-report-heading"><div><p className="eyebrow">ABBAH SHOP · OPERATIONS REPORT</p><h2>Repair & service performance</h2><p className="muted">{report.startDate} through {report.endDate}</p></div><span className="report-period-tag">{reportPeriod} report</span></header>
            <div className="metric-grid report-metrics">
              <div><strong>Repair revenue</strong><span>{money(report.repair.completedRevenueCents)}</span><small>{report.repair.completedJobs} completed repairs</small></div>
              <div><strong>Service revenue</strong><span>{money(report.service.completedRevenueCents)}</span><small>{report.service.completedJobs} completed services</small></div>
              <div><strong>Net collections</strong><span>{money(report.collectedCents)}</span><small>Payments less completed refunds</small></div>
              <div><strong>Outstanding</strong><span>{money(report.outstandingBalanceCents)}</span><small>Open job balances today</small></div>
              <div><strong>Estimated gross profit</strong><span>{money(report.grossProfitCents)}</span><small>After recorded parts and labour cost</small></div>
            </div>
            <div className="report-section-grid">
              <section className="report-data-section"><h3>Completed repairs</h3><div className="table-wrap"><table><thead><tr><th>Job</th><th>Customer / device</th><th>Completed</th><th>Total</th></tr></thead><tbody>{report.repair.jobs.map((job) => <tr key={job.jobNumber}><td>{job.jobNumber}</td><td>{job.customerName}<small>{[job.brand, job.model, job.deviceType].filter(Boolean).join(' · ')}</small></td><td>{new Date(job.completedAt).toLocaleDateString()}</td><td>{money(job.totalCents)}</td></tr>)}</tbody></table>{!report.repair.jobs.length && <p className="empty-state">No completed repairs in this period.</p>}</div></section>
              <section className="report-data-section"><h3>Completed services</h3><div className="table-wrap"><table><thead><tr><th>Job</th><th>Customer / service</th><th>Completed</th><th>Total</th></tr></thead><tbody>{report.service.jobs.map((job) => <tr key={job.jobNumber}><td>{job.jobNumber}</td><td>{job.customerName || 'Walk-in'}<small>{job.serviceName}</small></td><td>{new Date(job.completedAt).toLocaleDateString()}</td><td>{money(job.totalCents)}</td></tr>)}</tbody></table>{!report.service.jobs.length && <p className="empty-state">No completed services in this period.</p>}</div></section>
              <section className="report-data-section"><h3>Payments and refunds</h3><div className="table-wrap"><table><thead><tr><th>Date</th><th>Job / customer</th><th>Type</th><th>Method</th><th>Amount</th></tr></thead><tbody>{report.paymentEntries.map((entry) => <tr key={`${entry.entryType}-${entry.id}`}><td>{new Date(entry.createdAt).toLocaleString()}</td><td>{entry.jobNumber}<small>{entry.customerName}</small></td><td>{entry.entryType}</td><td>{entry.method}</td><td>{money(entry.amountCents)}</td></tr>)}</tbody></table>{!report.paymentEntries.length && <p className="empty-state">No collections or refunds in this period.</p>}</div></section>
              <section className="report-data-section"><h3>Repair stock movements</h3><div className="table-wrap"><table><thead><tr><th>Date</th><th>Job / part</th><th>Movement</th><th>Qty</th></tr></thead><tbody>{report.stockMovements.map((movement, index) => <tr key={`${movement.referenceNumber}-${movement.createdAt}-${index}`}><td>{new Date(movement.createdAt).toLocaleString()}</td><td>{movement.referenceNumber}<small>{movement.productName}</small></td><td>{movement.movementType.replace(/_/g, ' ')}</td><td>{movement.delta}</td></tr>)}</tbody></table>{!report.stockMovements.length && <p className="empty-state">No repair part movements in this period.</p>}</div></section>
            </div>
            <p className="report-cost-summary">Parts cost {money(report.repair.partsCostCents)} <span>·</span> Service labour cost {money(report.service.labourCostCents)} <span>·</span> Gross profit {money(report.grossProfitCents)}</p>
          </div>}
          {!report && <div className="empty-state report-empty-state">Choose a period or date range to view repair and service activity.</div>}
        </section>
      )}
    </section>
  )
}

function PaymentForm({ form, setForm, disabled, onSubmit }: {
  form: { amount: string; method: JobPayment['method']; reference: string; phone: string }
  setForm: React.Dispatch<React.SetStateAction<{ amount: string; method: JobPayment['method']; reference: string; phone: string }>>
  disabled: boolean
  onSubmit: () => void
}) {
  return <form className="product-form repair-payment-form" onSubmit={(event) => { event.preventDefault(); onSubmit() }}>
    <p className="muted">Cash is recorded immediately. M-Pesa sends a phone prompt and must be verified; bank and card payments need a reference.</p>
    <label>Payment amount (KES)<input required inputMode="decimal" value={form.amount} onChange={(event) => setForm((current) => ({ ...current, amount: event.target.value }))} /></label>
    <label>Method<select value={form.method} onChange={(event) => setForm((current) => ({ ...current, method: event.target.value as JobPayment['method'] }))}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank</option><option value="card">Card</option></select></label>
    {form.method === 'mpesa' && <label>M-Pesa phone<input required inputMode="tel" placeholder="254712345678" value={form.phone} onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))} /></label>}
    {form.method !== 'cash' && form.method !== 'mpesa' && <label>Payment reference<input required value={form.reference} onChange={(event) => setForm((current) => ({ ...current, reference: event.target.value }))} /></label>}
    <button className="button primary" disabled={disabled}>{disabled ? 'Recording payment...' : 'Record payment'}</button>
  </form>
}

function JobPaymentList({ payments, onVerify, onPrint, onCompleteReversal }: { payments: JobPayment[]; onVerify: (paymentId: string) => Promise<void>; onPrint: (payment: JobPayment) => void; onCompleteReversal?: (reversalId: string) => Promise<void> }) {
  if (!payments.length) return <p className="muted">No payments recorded.</p>
  return <div className="table-wrap"><table><thead><tr><th>Date</th><th>Method</th><th>Status</th><th>Reference</th><th>Amount</th><th></th></tr></thead><tbody>{payments.map((payment) => <React.Fragment key={payment.id}><tr><td>{new Date(payment.createdAt).toLocaleString()}</td><td>{payment.method}</td><td>{payment.status}</td><td>{payment.reference || '—'}</td><td>{money(payment.amountCents)}</td><td>{payment.method === 'mpesa' && payment.status === 'pending' && <button type="button" className="button secondary" onClick={() => void onVerify(payment.id)}>Verify M-Pesa</button>}{payment.status === 'completed' && <button type="button" className="button secondary" onClick={() => onPrint(payment)}>Print receipt</button>}</td></tr>{payment.reversals?.map((reversal) => <tr key={reversal.id}><td>{reversal.completedAt ? new Date(reversal.completedAt).toLocaleString() : '—'}</td><td>{reversal.refundMethod} refund</td><td>{reversal.status}</td><td>{reversal.reason}</td><td>{money(reversal.amountCents)}</td><td>{reversal.status === 'pending' && onCompleteReversal && <button className="button secondary" type="button" onClick={() => void onCompleteReversal(reversal.id)}>Confirm refund sent</button>}</td></tr>)}</React.Fragment>)}</tbody></table></div>
}

function ReversalForm({ payments, form, setForm, onSubmit }: {
  payments: JobPayment[]
  form: { paymentId: string; amount: string; refundMethod: JobPayment['method']; reason: string }
  setForm: React.Dispatch<React.SetStateAction<{ paymentId: string; amount: string; refundMethod: JobPayment['method']; reason: string }>>
  onSubmit: (event: React.FormEvent) => void
}) {
  const completed = payments.filter((payment) => payment.status === 'completed')
  if (!completed.length) return null
  return <form className="product-form repair-form-grid" onSubmit={onSubmit}>
    <h3>Owner payment reversal</h3>
    <label>Payment<select required value={form.paymentId} onChange={(event) => setForm((current) => ({ ...current, paymentId: event.target.value }))}><option value="">Select payment</option>{completed.map((payment) => <option key={payment.id} value={payment.id}>{payment.method} · {money(payment.amountCents)} · {payment.reference || payment.id.slice(0, 8)}</option>)}</select></label>
    <label>Reversal amount (KES)<input required inputMode="decimal" value={form.amount} onChange={(event) => setForm((current) => ({ ...current, amount: event.target.value }))} /></label>
    <label>Refund method<select value={form.refundMethod} onChange={(event) => setForm((current) => ({ ...current, refundMethod: event.target.value as JobPayment['method'] }))}><option value="cash">Cash</option><option value="mpesa">M-Pesa</option><option value="bank">Bank</option><option value="card">Card</option></select></label>
    <label>Reason<input required maxLength={300} value={form.reason} onChange={(event) => setForm((current) => ({ ...current, reason: event.target.value }))} /></label>
    <button className="button secondary">Record reversal</button>
  </form>
}

export default RepairServices
