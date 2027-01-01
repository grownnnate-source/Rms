# Campus Scoop — reducing order and payment mistakes at a campus café

**Assessment.** Campus Scoop is a suitable HCI prototype. During a busy break, an attendant must convey customizations to a cashier, and a manager needs to reconcile sales. A lost ticket, an incorrect quantity or an unconfirmed payment can lead to a wrong order or an incorrect sales record. The shared order number connects all three tasks.

## Evidence against the assignment

| Whiteboard expectation | Evidence from the original app | What this branch demonstrates |
| --- | --- | --- |
| A real-world problem | Customized café orders, a separate payment counter and a sales archive | Follow a single order from entry to review. Compare the item count, total and status at each step. |
| HCI theory and practice | Category tabs, a cart and role-specific screens | Explain the design choices below and test them with three people. |
| Design and development rules | The app already groups controls by job and uses familiar menu and cart concepts. Some actions gave incorrect feedback. | Cart corrections work by item ID. The server confirms changes. The interface explains failures and limits review to paid orders. |
| Functional prototype with at least three actors | The deployed attendant, cashier and manager all signed in and could see the same existing order. | Three independent browser tabs let three people act on the same ticket. |
| End-to-end communication among three users | The manager could observe orders but could not acknowledge an individual payment to the other two users. | The attendant sends the order, the cashier records a simulated payment and the manager reviews it. The review appears at both other terminals. |

This interprets communication as staff exchanging information through a shared task. The whiteboard does not explicitly require a chat feature. The group-size limit applies to the team separately from the number of software roles.

## How the course concepts apply

Slide numbers count from the title slide in each supplied PowerPoint.

| Course concept | Design decision | What to show |
| --- | --- | --- |
| Chapter 1, slides 43–46, user-centered design | Design around the attendant taking an order, the cashier collecting payment and the manager checking sales. | Ask a person in each role to complete the test below. Use their observations to choose the next change. |
| Chapter 1, slides 57–61, progressive disclosure, constraints, responsiveness and protection | Display topping options during customization. Disable empty submissions. Ask before clearing the cart. Wait for server confirmation. | Cancel a reset, then send an order. A pending order has no receipt or review button. |
| Chapter 2, slides 20 and 23, movement and short-term memory | Larger, labeled quantity buttons make corrections easier to target. Order numbers, totals and text statuses remain visible. | Change quantity and locate the same ticket without memorizing its contents. |
| Chapter 3, slides 18 and 31, conceptual models and direct manipulation | A cart represents the customer’s selections. Plus and minus immediately recalculate quantity, tax and total. | Change one item from one to two and back. Check the original total returns. |
| Chapter 4, slides 15–17 and 71, Norman’s execution and evaluation gaps, slips and repair | The button names the recipient. The receipt reflects actual status. A failed send leaves the cart and instructions on screen. | Explain how the attendant can tell whether an order arrived. If a response was lost, check the queue before retrying. |
| Chapter 4, slide 25, grouping controls | The cashier sees payment actions on the order. The manager reviews the same row in the archive. | Compare the actions available for pending and paid orders. |

## Run the classroom demo

Use Node.js 22.12 or newer. From the repository root in PowerShell, install dependencies once on a fresh checkout.

```powershell
npm.cmd ci --prefix backend
npm.cmd ci --prefix frontend
```

Start the app from the repository root.

```powershell
npm.cmd run demo --prefix backend
```

Open [the local app](http://127.0.0.1:5180/) in three new tabs. Use the three demo PINs in the README. Open separate tabs from the address bar to start with separate sessions. The API listens on 127.0.0.1 port 37182. Keep the terminal open. Ctrl+C ends the demo. Each start creates a fresh temporary database. No Atlas connection or payment key is required. On a new computer, allow time for the first MongoDB binary download. An existing mongod executable can be selected through MONGOMS_SYSTEM_BINARY in backend/.env.demo.local.

The public Vercel link shows the original deployment. The new review feature needs both the frontend and backend from this branch. Use the local launcher for the presentation. The normal seed command clears existing users and products in its configured database. The launcher seeds only its own temporary database.

## Two-minute demonstration

1. **Attendant** — Customize Vanilla Bean with one scoop, a waffle cone and Chocolate Chips. Add it, increase quantity to two and enter “Extra napkins”. Check the total of 667 ETB (580 plus 87 VAT). Select **Send to cashier** and read the confirmed number.
2. **Cashier** — Find that number. Check the note, two items and total. Before paying, ask the manager to show **Awaiting payment** in **Orders Archive**. Choose **Generate Payment** and confirm the **Classroom simulation** label. Select **Simulate payment** and return to the queue.
3. **Manager** — Match the ticket number and amount, check the demo receipt and choose **Mark reviewed**. Point out **Manager reviewed** on both other terminals. Refresh to show that the review persists for this demo session.

The attendant shows the three newest orders. Use one order at a time for the walkthrough.

## Verification and limitations

The browser walkthrough produced order #101 for 667 ETB. The cashier received the note and topping. Payment and review appeared in the other sessions, and the review survived a page reload. With the local API stopped, a separate attempted submission kept the cart and instructions, displayed a warning and produced no false confirmation. The live deployment was checked read-only. No real payment was tested.

Run the automated integration test from the backend directory with `node --test test/handoff.test.js`. It uses a temporary database and verifies the order, payment, manager-only review, duplicate rejection and persisted state. Run `npm.cmd run lint` and `npm.cmd run build` from the frontend directory.

**Usability evaluation still to do.** Give three classmates the roles above. Ask them to complete the task without coaching. Record time per task, wrong selections, requests for help and whether everyone independently identifies the final status. Ask each person what was confusing. Make one change based on the observations and repeat the task. No participant results are claimed here.

**Prototype limits.** Treat the public PINs as demonstration credentials. The original data model stores PINs directly, and the staff directory returns them. Do not use real staff or customer data. The classroom workflow demonstrates coordination. Real payment processing, production access controls and a complete accessibility audit are outside this test.
