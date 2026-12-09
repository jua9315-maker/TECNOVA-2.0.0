import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  deriveUsernameFromEmail,
  isValidUsername,
  normalizeUsername,
  STORE_ID,
  type TeamMember,
  type UserProfile,
  type UserRole,
} from '../types/store';
import {
  authenticateLocalUser,
  ensureLocalDbReady,
  getAccountByUid,
  getSessionUid,
  isDefaultAdminPasswordUntouched,
  setSessionUid,
  subscribeLocalStore,
  toUserProfile,
} from '../lib/localDb';
import {
  ensureCloudSyncInitialized,
  getCloudSyncState,
  signInWithGoogleCloud,
  signOutGoogleCloud,
  subscribeCloudSyncState,
  syncNowWithCloud,
  type CloudSyncState,
} from '../lib/cloudSync';

export interface LocalAuthUser {
  uid: string;
  username: string;
  displayName: string;
  authMode?: 'local' | 'google';
}

interface AuthContextValue {
  user: LocalAuthUser | null;
  profile: UserProfile | null;
  loading: boolean;
  authError: string | null;
  actualRole: UserRole;
  activeViewRole: UserRole;
  isDefaultAdminPasswordActive: boolean;
  cloudState: CloudSyncState;
  setActiveViewRole: (role: UserRole) => void;
  signInWithUsername: (username: string, password: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  disconnectGoogleCloud: () => Promise<void>;
  syncCloudNow: () => Promise<void>;
  signOut: () => Promise<void>;
  clearAuthError: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function buildGoogleProfile(cloud: CloudSyncState): UserProfile {
  const email = cloud.email || '';
  const username = deriveUsernameFromEmail(email);
  const role: UserRole = cloud.role === 'admin' ? 'admin' : 'staff';
  return {
    id: cloud.uid || 'google_user',
    uid: cloud.uid || 'google_user',
    username,
    email,
    displayName: cloud.displayName || username,
    role,
    allowedTabs: cloud.allowedTabs,
    active: cloud.authorized,
    storeId: STORE_ID,
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<LocalAuthUser | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [activeViewRole, setActiveViewRole] = useState<UserRole>('staff');
  const [isDefaultAdminPasswordActive, setIsDefaultAdminPasswordActive] =
    useState(false);
  const [cloudState, setCloudState] = useState<CloudSyncState>(() =>
    getCloudSyncState()
  );

  useEffect(() => {
    let active = true;
    ensureCloudSyncInitialized();

    async function bootstrapSession() {
      try {
        await ensureLocalDbReady();
        const untouched = await isDefaultAdminPasswordUntouched();
        if (active) setIsDefaultAdminPasswordActive(untouched);

        const sessionUid = await getSessionUid();
        if (sessionUid) {
          const account = await getAccountByUid(sessionUid);
          if (account && active) {
            setUser({
              uid: account.uid,
              username: account.username,
              displayName: account.displayName,
              authMode: 'local',
            });
            setProfile(toUserProfile(account));
            setActiveViewRole(account.role);
          } else {
            await setSessionUid(null);
          }
        }
      } catch (err) {
        if (active) {
          setAuthError(
            err instanceof Error
              ? err.message
              : 'No se pudo inicializar la base de datos local.'
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void bootstrapSession();

    const unsubCloud = subscribeCloudSyncState((nextCloud) => {
      if (!active) return;
      setCloudState(nextCloud);

      setUser((currentUser) => {
        if (currentUser && currentUser.authMode !== 'google') {
          return currentUser;
        }
        if (nextCloud.authorized && nextCloud.uid) {
          const googleProfile = buildGoogleProfile(nextCloud);
          setProfile(googleProfile);
          setActiveViewRole((prev) =>
            currentUser?.authMode === 'google'
              ? prev === 'staff' && googleProfile.role === 'admin'
                ? 'staff'
                : googleProfile.role
              : googleProfile.role
          );
          return {
            uid: nextCloud.uid,
            username: googleProfile.username,
            displayName: googleProfile.displayName,
            authMode: 'google',
          };
        }
        if (currentUser?.authMode === 'google' && !nextCloud.firebaseUser) {
          setProfile(null);
          return null;
        }
        return currentUser;
      });
    });

    const unsubAccounts = subscribeLocalStore<TeamMember>(
      'accounts',
      async (members) => {
        const untouched = await isDefaultAdminPasswordUntouched();
        if (active) setIsDefaultAdminPasswordActive(untouched);

        setUser((currentUser) => {
          if (!currentUser || currentUser.authMode === 'google') return currentUser;
          const matched = members.find((m) => m.uid === currentUser.uid);
          if (matched) {
            setProfile((prev) =>
              prev
                ? {
                    ...prev,
                    username: matched.username,
                    displayName: matched.displayName,
                    role: matched.role,
                    allowedTabs: matched.allowedTabs,
                    active: matched.active,
                  }
                : null
            );
            if (matched.role !== 'admin' && matched.role !== 'developer') {
              setActiveViewRole('staff');
            }
          }
          return currentUser;
        });
      }
    );

    return () => {
      active = false;
      unsubCloud();
      unsubAccounts();
    };
  }, []);

  const signInWithUsername = async (username: string, password: string) => {
    setAuthError(null);
    const clean = normalizeUsername(username);
    if (!isValidUsername(clean)) {
      setAuthError(
        'Ingresa un nombre de usuario válido (3 a 40 caracteres: letras, números, ".", "_" o "-").'
      );
      return;
    }
    if (!password || password.length < 6) {
      setAuthError('La contraseña debe tener al menos 6 caracteres.');
      return;
    }

    try {
      const account = await authenticateLocalUser(clean, password);
      setUser({
        uid: account.uid,
        username: account.username,
        displayName: account.displayName,
        authMode: 'local',
      });
      setProfile(toUserProfile(account));
      setActiveViewRole(account.role);
      const untouched = await isDefaultAdminPasswordUntouched();
      setIsDefaultAdminPasswordActive(untouched);
    } catch (err) {
      setAuthError(
        err instanceof Error
          ? err.message
          : 'No se pudo iniciar sesión. Verifica tus credenciales.'
      );
    }
  };

  const signInWithGoogle = async () => {
    setAuthError(null);
    try {
      const nextCloud = await signInWithGoogleCloud();
      if (!nextCloud.authorized) {
        setAuthError(
          nextCloud.errorMessage ||
            'Tu cuenta de Google aún no está autorizada para acceder a esta tienda.'
        );
      }
    } catch (err) {
      setAuthError(
        err instanceof Error
          ? err.message
          : 'No se pudo iniciar sesión con Google.'
      );
    }
  };

  const disconnectGoogleCloud = async () => {
    await signOutGoogleCloud();
  };

  const syncCloudNow = async () => {
    await syncNowWithCloud();
  };

  const signOut = async () => {
    const wasGoogleSession = user?.authMode === 'google';
    await setSessionUid(null);
    setUser(null);
    setProfile(null);
    setActiveViewRole('staff');
    if (wasGoogleSession) {
      await signOutGoogleCloud();
    }
  };

  const actualRole: UserRole =
    profile?.role === 'developer'
      ? 'developer'
      : profile?.role === 'admin'
        ? 'admin'
        : 'staff';

  const handleSetViewRole = (role: UserRole) => {
    if (actualRole === 'developer') {
      setActiveViewRole(role === 'staff' ? 'staff' : 'developer');
    } else if (actualRole === 'admin') {
      setActiveViewRole(role === 'staff' ? 'staff' : 'admin');
    } else {
      setActiveViewRole('staff');
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        authError,
        actualRole,
        activeViewRole:
          actualRole === 'admin' || actualRole === 'developer'
            ? activeViewRole
            : 'staff',
        isDefaultAdminPasswordActive,
        cloudState,
        setActiveViewRole: handleSetViewRole,
        signInWithUsername,
        signInWithGoogle,
        disconnectGoogleCloud,
        syncCloudNow,
        signOut,
        clearAuthError: () => setAuthError(null),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth debe utilizarse dentro de AuthProvider');
  }
  return ctx;
}
