import WalletConnectProvider from "@walletconnect/ethereum-provider";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { BrowserProvider as EthersWeb3 } from "ethers";
import { ChainData } from "../types/chain";

type ProviderRequest = {
  method: string;
  params?: unknown[];
};

type ProviderListener = (...args: unknown[]) => void;

interface Eip1193Provider {
  on(event: string, listener: ProviderListener): void;
  removeListener?(event: string, listener: ProviderListener): void;
  request(args: ProviderRequest): Promise<unknown>;
}

interface Web3ModalOptions {
  cacheProvider: boolean;
  providerOptions: Record<
    string,
    {
      package: typeof WalletConnectWrapper;
      options: Record<string, never>;
    }
  >;
}

interface Web3ModalInstance {
  connect(): Promise<Eip1193Provider>;
}

interface Web3ModalModule {
  default: new (options: Web3ModalOptions) => Web3ModalInstance;
}

export type AddChainParameters = Pick<
  ChainData,
  | "name"
  | "chainId"
  | "nativeCurrency"
  | "rpc"
  | "explorers"
  | "infoURL"
>;

interface Web3ContextValue {
  web3: Eip1193Provider | null;
  setWeb3: Dispatch<SetStateAction<Eip1193Provider | null>>;
  handleConnect: () => Promise<void>;
  isConnected: boolean;
  handleAddChain: (chain: AddChainParameters) => Promise<void>;
  address?: string;
  connectionError: Error | null;
}

class WalletConnectWrapper implements Eip1193Provider {
  #provider: Eip1193Provider | null = null;

  async enable(): Promise<void> {
    const provider = (await WalletConnectProvider.init({
      projectId: process.env.GATSBY_WALLETCONNECT_PROJECT_ID ?? "",
      chains: [1],
      showQrModal: true,
      methods: ["wallet_addEthereumChain"],
    })) as unknown as Eip1193Provider;

    this.#provider = provider;
    await provider.request({ method: "eth_requestAccounts" });
  }

  on(event: string, listener: ProviderListener): void {
    this.getProvider().on(event, listener);
  }

  removeListener(event: string, listener: ProviderListener): void {
    this.#provider?.removeListener?.(event, listener);
  }

  request(args: ProviderRequest): Promise<unknown> {
    return this.getProvider().request(args);
  }

  private getProvider(): Eip1193Provider {
    if (!this.#provider) {
      throw new Error("The WalletConnect provider has not been enabled.");
    }
    return this.#provider;
  }
}

const Web3Modal =
  typeof window !== "undefined"
    ? (require("web3modal") as Web3ModalModule)
    : null;

const defaultContextValue: Web3ContextValue = {
  web3: null,
  setWeb3: () => undefined,
  handleConnect: async () => undefined,
  isConnected: false,
  handleAddChain: async () => undefined,
  address: undefined,
  connectionError: null,
};

export const Web3Context = createContext<Web3ContextValue>(defaultContextValue);

export function useWeb3Context(): Web3ContextValue {
  return useContext(Web3Context);
}

export const Web3Provider = ({ children }: { children: ReactNode }) => {
  const [web3, setWeb3] = useState<Eip1193Provider | null>(null);
  const [address, setAddress] = useState<string | undefined>(undefined);
  const [connectionError, setConnectionError] = useState<Error | null>(null);
  const providerOptions = useMemo(() => {
    if (!process.env.GATSBY_WALLETCONNECT_PROJECT_ID) return null;

    return {
      walletconnect: {
        package: WalletConnectWrapper,
        options: {},
      },
    } satisfies Web3ModalOptions["providerOptions"];
  }, []);
  const web3Modal = useMemo(() => {
    if (!Web3Modal || !providerOptions) return null;
    return new Web3Modal.default({
      cacheProvider: true,
      providerOptions,
    });
  }, [providerOptions]);
  const ethersProvider = useMemo(
    () => (web3 ? new EthersWeb3(web3, "any") : null),
    [web3],
  );

  const handleConnect = useCallback(async () => {
    setConnectionError(null);
    if (!web3Modal) {
      const error = new Error(
        "GATSBY_WALLETCONNECT_PROJECT_ID is not configured.",
      );
      setConnectionError(error);
      return;
    }

    try {
      setWeb3(await web3Modal.connect());
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      setConnectionError(error);
    }
  }, [web3Modal]);

  const handleAddChain = useCallback(
    async (chain: AddChainParameters) => {
      if (!ethersProvider) return;

      const blockExplorerUrls = chain.explorers
        ?.map((explorer) => explorer.url)
        .filter(Boolean);
      await ethersProvider.send("wallet_addEthereumChain", [
        {
          chainId: `0x${chain.chainId.toString(16)}`,
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: chain.rpc,
          ...(blockExplorerUrls?.length
            ? { blockExplorerUrls }
            : chain.infoURL
              ? { blockExplorerUrls: [chain.infoURL] }
              : {}),
        },
      ]);
    },
    [ethersProvider],
  );

  useEffect(() => {
    if (!web3 || !ethersProvider) return;

    const updateInfo = async () => {
      try {
        const signer = await ethersProvider.getSigner();
        setAddress(await signer.getAddress());
      } catch {
        setAddress(undefined);
      }
    };
    const handleProviderChange: ProviderListener = () => {
      void updateInfo();
    };

    web3.on("accountsChanged", handleProviderChange);
    web3.on("chainChanged", handleProviderChange);
    void updateInfo();

    return () => {
      web3.removeListener?.("accountsChanged", handleProviderChange);
      web3.removeListener?.("chainChanged", handleProviderChange);
    };
  }, [ethersProvider, web3]);

  return (
    <Web3Context.Provider
      value={{
        web3,
        setWeb3,
        handleConnect,
        isConnected: web3 !== null,
        handleAddChain,
        address,
        connectionError,
      }}
    >
      {children}
    </Web3Context.Provider>
  );
};
