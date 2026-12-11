import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './contexts/AuthContext';
import RequireAuth from './components/RequireAuth';
import Layout from './components/Layout';
import Dashboard from './pages/Dashboard';
import Research from './pages/Research';
import Ideas from './pages/Ideas';
import Portfolio from './pages/Portfolio';
import Holdings from './pages/Holdings';
import TradeJournal from './pages/TradeJournal';
import Settings from './pages/Settings';
import InvestingSettings from './pages/InvestingSettings';
import PersonalFinanceSettings from './pages/PersonalFinanceSettings';
import TestPage from './pages/TestPage';
import IPS from './pages/IPS';
import Budgets from './pages/Budgets';
import Expenses from './pages/Expenses';
import ReviewQueue from './pages/ReviewQueue';
import MonthlyClose from './pages/MonthlyClose';
import Pacing from './pages/Pacing';
import FinanceChat from './pages/FinanceChat';
import Planner from './pages/Planner';
import QuarterlyReview from './pages/QuarterlyReview';
import Accounts from './pages/Accounts';
import Reports from './pages/Reports';
import Carrots from './pages/Carrots';
import Trips from './pages/Trips';
import AnnualPlan from './pages/AnnualPlan';
import OAuthCallback from './pages/OAuthCallback';
import AccountSnapshot from './pages/AccountSnapshot';
import Bets from './pages/Bets';
import BetDetail from './pages/BetDetail';
import Portfolios from './pages/Portfolios';
import Options from './pages/Options';
import Analyst from './pages/Analyst';
import Login from './pages/Login';
import Security from './pages/Security';
import Privacy from './pages/Privacy';
import { Toaster } from './components/ui';

// Create a query client
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <Toaster />
        <Router>
          <Routes>
            {/* Public routes. Everything else requires auth. */}
            <Route path="/login" element={<Login />} />
            <Route path="/privacy" element={<Privacy />} />

            {/* Protected routes */}
            <Route
              path="*"
              element={
                <RequireAuth>
                  <Layout>
                    <Routes>
                      <Route path="/" element={<Dashboard />} />
                      <Route path="/test" element={<TestPage />} />
                      <Route path="/research" element={<Research />} />
                      <Route path="/ideas" element={<Ideas />} />
                      <Route path="/portfolio" element={<Portfolio />} />
                      <Route path="/portfolios" element={<Portfolios />} />
                      <Route path="/holdings" element={<Holdings />} />
                      <Route path="/bets" element={<Bets />} />
                      <Route path="/bets/:id" element={<BetDetail />} />
                      <Route path="/options" element={<Options />} />
                      <Route path="/analyst" element={<Analyst />} />
                      <Route path="/trades" element={<TradeJournal />} />
                      <Route path="/ips" element={<IPS />} />
                      <Route path="/account-snapshot" element={<AccountSnapshot />} />
                      <Route path="/budgets" element={<Budgets />} />
                      <Route path="/expenses" element={<Expenses />} />
                      <Route path="/review" element={<ReviewQueue />} />
                      <Route path="/close" element={<MonthlyClose />} />
                      <Route path="/pacing" element={<Pacing />} />
                      <Route path="/chat" element={<FinanceChat />} />
                      <Route path="/plan" element={<Planner />} />
                      <Route path="/quarterly" element={<QuarterlyReview />} />
                      <Route path="/accounts" element={<Accounts />} />
                      <Route path="/reports" element={<Reports />} />
                      <Route path="/carrots" element={<Carrots />} />
                      <Route path="/trips" element={<Trips />} />
                      <Route path="/year-plan" element={<AnnualPlan />} />
                      <Route path="/oauth-callback" element={<OAuthCallback />} />
                      <Route path="/settings" element={<Settings />} />
                      <Route path="/security" element={<Security />} />
                      <Route path="/investing-settings" element={<InvestingSettings />} />
                      <Route path="/personal-finance-settings" element={<PersonalFinanceSettings />} />
                    </Routes>
                  </Layout>
                </RequireAuth>
              }
            />
          </Routes>
        </Router>
      </AuthProvider>
    </QueryClientProvider>
  );
}

export default App;
