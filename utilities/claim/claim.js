const axios = require('axios')
const Web3 = require('web3')
const HDWalletProvider = require('@truffle/hdwallet-provider')
const { program } = require('commander')
const BN = require('bn.js')
const fs = require('fs')
const path = require('path')
const audius = require('@audius/libs')

const defaultRegistryAddress = '0xd976d3b4f4e22a238c1A736b6612D22f17b6f64C'
const defaultTokenAddress = '0x18aAA7115705e8be94bfFEBDE57Af9BFc265B998'
const splitterAddress = '0x69eaacad9c08bf3a809688395a5f2f0ccac5aa0d'
const splitterABI = require('./ERC20Splitter.json')
const ethRewardsManagerAddress = '0x5aa6B99A2B461bA8E97207740f0A689C5C39C3b0'
const ethRewardsManagerABI = require('./EthRewardsManager.json')
const { UniversalAddress, Wormhole, encoding, wormhole, signSendWait } = require('@wormhole-foundation/sdk')
const ethTokenBridgeEmitter = new UniversalAddress(
  '0x0000000000000000000000003ee18b2214aff97000d974cf647e7c347e8fa585'
)
const rewardsTokenAccount = '0x24ed9849acc336ae6f829b25702ba7df978a93f4fddfe65efb62472bec37a1f6'
const ethAudioToken = '0x00000000000000000000000018aaa7115705e8be94bffebde57af9bfc265b998'
const { Connection, Keypair, PublicKey } = require('@solana/web3.js')
const solana = require('@wormhole-foundation/sdk/solana').default
const evm = require('@wormhole-foundation/sdk/evm').default

async function configureLibs(ethRegistryAddress, ethTokenAddress, ethRpcEndpoint) {
  const configuredWeb3 = await audius.Utils.configureWeb3(ethRpcEndpoint, null, false)

  const audiusLibsConfig = {
    ethWeb3Config: audius.configEthWeb3(ethTokenAddress, ethRegistryAddress, configuredWeb3, '0x0'),
    isServer: true,
  }

  const libs = new audius(audiusLibsConfig)
  await libs.init()

  return libs
}

async function getClaimsManagerContract(ethRegistryAddress, ethTokenAddress, web3) {
  const audiusLibs = await configureLibs(ethRegistryAddress, ethTokenAddress, web3.eth.currentProvider)
  await audiusLibs.ethContracts.ClaimsManagerClient.init()
  return new web3.eth.Contract(
    audiusLibs.ethContracts.ClaimsManagerClient._contract.options.jsonInterface,
    audiusLibs.ethContracts.ClaimsManagerClient._contract.options.address
  )
}

async function getDelegateManagerContract(ethRegistryAddress, ethTokenAddress, web3) {
  const audiusLibs = await configureLibs(ethRegistryAddress, ethTokenAddress, web3.eth.currentProvider)
  await audiusLibs.ethContracts.DelegateManagerClient.init()
  return new web3.eth.Contract(
    audiusLibs.ethContracts.DelegateManagerClient._contract.options.jsonInterface,
    audiusLibs.ethContracts.DelegateManagerClient._contract.options.address
  )
}

async function getEthRewardsManagerContract(ethRegistryAddress, ethTokenAddress, web3) {
  const audiusLibs = await configureLibs(ethRegistryAddress, ethTokenAddress, web3.eth.currentProvider)
  return new web3.eth.Contract(
    ethRewardsManagerABI,
    ethRewardsManagerAddress
  )
}

async function balanceOf(ethRegistryAddress, ethTokenAddress, web3, address) {
  const audiusLibs = await configureLibs(ethRegistryAddress, ethTokenAddress, web3.eth.currentProvider)
  return audiusLibs.ethContracts.AudiusTokenClient.balanceOf(address)
}

async function getSplitterContract(splitterAddress, web3) {
  return new web3.eth.Contract(
    splitterABI,
    splitterAddress
  )
}

async function getWormholeSolanaSigner(chain, feePayerSecretKey, solanaRpcEndpoint) {
  const signer = (await (
    await solana()
  ).getSigner(new Connection(solanaRpcEndpoint), feePayerSecretKey, {
    priorityFee: {
      // take the middle priority fee
      percentile: 0.5,
      // juice the base fee taken from priority fee percentile
      percentileMultiple: 2,
      // at least 1 lamport/compute unit
      min: 1,
      // at most 1000 lamport/compute unit
      max: 1000,
    },
    sendOpts: {
      skipPreflight: true,
    },
  }))
  return {
    signer,
    address: Wormhole.chainAddress(chain.chain, signer.address()),
  };
};

async function redeemTransactions(
  transactions,
  ethRpcEndpoint,
  solanaRpcEndpoint,
  { onComplete = () => {}, dryRun = false } = {}
) {
  if (transactions.length === 0) {
    console.log('No transactions to redeem')
    return
  }
  const wh = await wormhole('Mainnet', [evm, solana], {
    chains: {
      Ethereum: { rpc: ethRpcEndpoint },
      Solana: { rpc: solanaRpcEndpoint },
    },
  })
  const sendChain = wh.getChain('Ethereum')
  const receiveChain = wh.getChain('Solana')
  const tokenBridge = await receiveChain.getTokenBridge()
  const solanaConnection = new Connection(solanaRpcEndpoint)
  const coreBridge = new PublicKey('worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth')
  const [bridgeConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from('Bridge')],
    coreBridge
  )
  const bridgeInfo = await solanaConnection.getAccountInfo(bridgeConfig, 'finalized')
  if (!bridgeInfo || bridgeInfo.data.length < 4) {
    throw new Error('Cannot read Solana Wormhole Guardian set')
  }
  const activeGuardianSet = bridgeInfo.data.readUInt32LE(0)
  let signer
  let feePayer

  for (const transferId of transactions) {
    console.log('Checking Wormhole redemption:', transferId)
    const message = /^\d+$/.test(transferId)
      ? {
          chain: 'Ethereum',
          emitter: ethTokenBridgeEmitter,
          sequence: BigInt(transferId),
        }
      : (await sendChain.parseTransaction(transferId))[0]
    if (!message) throw new Error(`No Wormhole message found for ${transferId}`)
    const vaa = await wh.getVaa(message, 'TokenBridge:Transfer', 3600000)
    if (!vaa) throw new Error(`No signed VAA found for ${transferId}`)
    if (
      vaa.payload.to.chain !== 'Solana' ||
      vaa.payload.to.address.toString().toLowerCase() !== rewardsTokenAccount ||
      vaa.payload.token.chain !== 'Ethereum' ||
      vaa.payload.token.address.toString().toLowerCase() !== ethAudioToken
    ) {
      throw new Error(`Transfer ${transferId} is not AUDIO for the Solana rewards account`)
    }

    const isComplete = await tokenBridge.isTransferCompleted(vaa)
    if (!isComplete && vaa.guardianSet !== activeGuardianSet) {
      const index = Buffer.alloc(4)
      index.writeUInt32BE(vaa.guardianSet)
      const [guardianSet] = PublicKey.findProgramAddressSync(
        [Buffer.from('GuardianSet'), index],
        coreBridge
      )
      const info = await solanaConnection.getAccountInfo(guardianSet, 'finalized')
      if (!info || info.data.length < 12) {
        throw new Error(`Cannot read Guardian set ${vaa.guardianSet}`)
      }
      const expirationOffset = 8 + info.data.readUInt32LE(4) * 20 + 4
      if (info.data.length < expirationOffset + 4) {
        throw new Error(`Invalid Guardian set ${vaa.guardianSet} account`)
      }
      const expiresAt = info.data.readUInt32LE(expirationOffset)
      if (expiresAt !== 0 && expiresAt <= Math.floor(Date.now() / 1000)) {
        throw new Error(
          `Transfer ${transferId} uses expired Guardian set ${vaa.guardianSet}; ` +
          `request Wormhole re-observation for active set ${activeGuardianSet}`
        )
      }
    }
    if (dryRun) {
      console.log(`${transferId}: ${isComplete ? 'already redeemed' : 'ready to redeem'}`)
      continue
    }
    if (!isComplete) {
      const feePayerSecretKey = process.env.FEE_PAYER_SECRET_KEY
      if (!feePayerSecretKey) throw new Error('FEE_PAYER_SECRET_KEY is required for redemption')
      feePayer ||= Keypair.fromSecretKey(encoding.b58.decode(feePayerSecretKey))
      if ((await solanaConnection.getBalance(feePayer.publicKey)) < 10_000_000) {
        throw new Error('Solana fee payer needs at least 0.01 SOL')
      }
      signer ||= await getWormholeSolanaSigner(receiveChain, feePayerSecretKey, solanaRpcEndpoint)
      const redeemTxs = tokenBridge.redeem(signer.address.address, vaa)
      await signSendWait(receiveChain, redeemTxs, signer.signer)
    }
    if (!(await tokenBridge.isTransferCompleted(vaa))) {
      throw new Error(`Solana redemption did not complete for ${transferId}`)
    }
    console.log('Wormhole redemption confirmed:', transferId)
    onComplete(transferId)
  }
}

async function initiateRound(privateKey, { ethRegistryAddress, ethTokenAddress, ethRpcEndpoint, solanaRpcEndpoint, gas, gasPrice, transferRewardsToSolana }) {
  const web3 = new Web3(
    new HDWalletProvider({
      privateKeys: [privateKey],
      providerOrUrl: ethRpcEndpoint,
    })
  )
  web3.eth.transactionPollingTimeout = 3600
  const accountAddress = web3.eth.accounts.privateKeyToAccount(privateKey).address

  const claimsManagerContract = await getClaimsManagerContract(ethRegistryAddress, ethTokenAddress, web3)

  const lastFundedBlock = await claimsManagerContract.methods.getLastFundedBlock().call()
  const requiredBlockDiff = await claimsManagerContract.methods.getFundingRoundBlockDiff().call()

  const currentBlock = await web3.eth.getBlockNumber()
  const blockDiff = currentBlock - lastFundedBlock - 12
  if (gasPrice === undefined) {
    gasPrice = await web3.eth.getGasPrice()
    console.log('Calculated Gas Price:', gasPrice)
  }

  console.log('\nInitiating Round\n================================\n')
  if (blockDiff > requiredBlockDiff) {
    if (gas === undefined) {
      console.log('Estimating Gas')
      gas = await claimsManagerContract.methods.initiateRound().estimateGas()
      console.log('Calculated Gas:', gas)
    }
  
    console.log('Initializing Round')
    await claimsManagerContract.methods.initiateRound().send({
      from: accountAddress,
      gas,
      gasPrice
    })
    console.log('Successfully initiated Round')
  } else {
    console.log(`Block difference of ${requiredBlockDiff} not met, ${requiredBlockDiff - blockDiff} blocks remaining`)
  }

  console.log('\nTransferring from splitter\n================================\n')
  // Transfer from the splitter to EthRewardsManager and Grants recipients
  const splitterContract = await getSplitterContract(splitterAddress, web3)
  const value = await balanceOf(ethRegistryAddress, ethTokenAddress, web3, splitterAddress)
  console.log(`Splitter holding ${value.div(new BN('1000000000000000000')).toString()} $AUDIO`)
  if (value.gt(new BN(0))) {
    console.log('Transferring from splitter to EthRewardsManager and Grants recipients')
    gas = await splitterContract.methods.transfer().estimateGas()
    await splitterContract.methods.transfer().send({
      from: accountAddress,
      gas
    })
  } else {
    console.log('No value to transfer from splitter')
  }
  
  const wormholeFile = path.join(__dirname, 'wormholeTransactions.txt')  
  if (transferRewardsToSolana) {
    const feePayerSecretKey = process.env.FEE_PAYER_SECRET_KEY
    if (!feePayerSecretKey) throw new Error('FEE_PAYER_SECRET_KEY is required before an Ethereum transfer')
    const solanaConnection = new Connection(solanaRpcEndpoint)
    await solanaConnection.getLatestBlockhash()
    const feePayer = Keypair.fromSecretKey(encoding.b58.decode(feePayerSecretKey))
    if ((await solanaConnection.getBalance(feePayer.publicKey)) < 10_000_000) {
      throw new Error('Solana fee payer needs at least 0.01 SOL')
    }

    console.log('\nTransferring from EthRewardsManager to SolanaRewardsManager\n================================\n')
    const ethRewardsManagerContract = await getEthRewardsManagerContract(ethRegistryAddress, ethTokenAddress, web3)
    const value = await balanceOf(ethRegistryAddress, ethTokenAddress, web3, ethRewardsManagerAddress)
    console.log(`EthRewardsManager holding ${value.div(new BN('1000000000000000000')).toString()} $AUDIO`)
    console.log(value.toString())
    // Check for minimum amount of $AUDIO to transfer. Sub 1 $AUDIO is possible because of wormhole dust / transfer minimums
    if (value.gt(new BN('1000000000000000000'))) {
      console.log('Transferring from EthRewardsManager to wormhole')
      const arbiterFee = '10000000000'
      const nonce = 2
      gas = await ethRewardsManagerContract.methods.transferToSolana(arbiterFee, nonce).estimateGas()
      const tx = await ethRewardsManagerContract.methods.transferToSolana(arbiterFee, nonce).send({
        from: accountAddress,
        gas,
        gasPrice
      })

      const txHash = tx.transactionHash
      console.log('Successfully transferred to wormhole, transaction:', txHash)
      // Append transaction hash to file
      fs.appendFileSync(wormholeFile, txHash + '\n')
      // Wait for 30 seconds to ensure the VAA is processed
      await new Promise((resolve) => setTimeout(resolve, 30_000))
    }

    // Read and process all pending transactions
    let transactions = []
    try {
      transactions = fs.readFileSync(wormholeFile, 'utf8').split('\n').filter(Boolean)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    await redeemTransactions(transactions, ethRpcEndpoint, solanaRpcEndpoint, {
      onComplete: (completedHash) => {
        transactions = transactions.filter((tx) => tx !== completedHash)
        fs.writeFileSync(wormholeFile, transactions.join('\n') + (transactions.length ? '\n' : ''))
      },
    })
  } else {
    console.log('No value to transfer from EthRewardsManager')
  }
}

async function claimRewards(
  spOwnerWallet,
  privateKey,
  { ethRegistryAddress, ethTokenAddress, ethRpcEndpoint, gas, gasPrice }
) {
  const web3 = new Web3(
    new HDWalletProvider({
      privateKeys: [privateKey],
      providerOrUrl: ethRpcEndpoint,
    })
  )

  web3.eth.transactionPollingTimeout = 3600
  const accountAddress = web3.eth.accounts.privateKeyToAccount(privateKey).address

  const claimsManagerContract = await getClaimsManagerContract(ethRegistryAddress, ethTokenAddress, web3)
  const delegateManagerContract = await getDelegateManagerContract(ethRegistryAddress, ethTokenAddress, web3)

  const claimPending = await claimsManagerContract.methods.claimPending(spOwnerWallet).call()

  if (claimPending) {
    if (gas === undefined) {
      console.log('Estimating Gas')
      gas = await delegateManagerContract.methods.claimRewards(spOwnerWallet).estimateGas()
      console.log('Calculated Gas:', gas)

      const gasPrice = await web3.eth.getGasPrice()
      const estimatedFee = gas * gasPrice
      console.log('Estimated Fee:', web3.utils.fromWei(estimatedFee.toString(), 'ether'), 'ETH')
    }

    console.log('Claiming Rewards')
    await delegateManagerContract.methods.claimRewards(spOwnerWallet).send({
      from: accountAddress,
      gas,
      gasPrice: gasPrice ? web3.utils.toWei(gasPrice, 'gwei') : (await web3.eth.getGasPrice()),
    })
    console.log('Claimed Rewards successfully')
  } else {
    console.log('No claims pending')
  }
}

async function main() {
  program
    .command('redeem-pending <transfers>')
    .description('Redeem existing rewards transfers by Ethereum hash or Wormhole sequence')
    .requiredOption('--eth-rpc-endpoint <ethRpcEndpoint>', 'Eth RPC endpoint')
    .requiredOption('--solana-rpc-endpoint <solanaRpcEndpoint>', 'Solana RPC endpoint')
    .option('--dry-run', 'Check redemption state without signing or sending transactions')
    .action(async (transfers, options) => {
      const transactions = transfers.split(',').map((id) => id.trim())
      if (transactions.some((id) => !/^(?:0x[0-9a-fA-F]{64}|\d+)$/.test(id))) {
        throw new Error('Expected comma-separated Ethereum hashes or Wormhole sequences')
      }
      await redeemTransactions(transactions, options.ethRpcEndpoint, options.solanaRpcEndpoint, {
        dryRun: options.dryRun,
      })
    })

  program
    .command('initiate-round <privateKey>')
    .description('Initiates new round for claiming rewards')
    .requiredOption('--eth-rpc-endpoint <ethRpcEndpoint>', 'Eth RPC endpoint')
    .requiredOption('--solana-rpc-endpoint <solanaRpcEndpoint>', 'Solana RPC endpoint')
    .option('--eth-registry-address <ethRegistryAddress>', 'Registry contract address', defaultRegistryAddress)
    .option('--eth-token-address <ethTokenAddress>', 'Token contract address', defaultTokenAddress)
    .option('--gas <gas>', 'amount of gas to use')
    .option('--gas-price <gasPrice>', 'gas price in gwei')
    .option('--transfer-rewards-to-solana', 'whether to also transfer rewards to solana rewards manager on success. Requires env vars to be set.', false)
    .action(initiateRound)

  program
    .command('claim-rewards <spOwnerWallet> <privateKey>')
    .description('Claim rewards for given spOwnerWallet')
    .requiredOption('--eth-rpc-endpoint <ethRpcEndpoint>', 'Eth RPC endpoint')
    .option('--eth-registry-address <ethRegistryAddress>', 'Registry contract address', defaultRegistryAddress)
    .option('--eth-token-address <ethTokenAddress>', 'Token contract address', defaultTokenAddress)
    .option('--gas <gas>', 'ammount of gas to use')
    .option('--gas-price <gasPrice>', 'gas price in gwei')
    .action(claimRewards)

  try {
    await program.parseAsync(process.argv)
    process.exit(0)
  } catch (e) {
    console.error(e)
    process.exit(1)
  }
}

main()
